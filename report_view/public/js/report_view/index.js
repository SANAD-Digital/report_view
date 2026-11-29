// Report View page (/desk/report-view/<report_name>, ADR-005).
// Flow: get_meta -> report script -> filters -> api.run -> adapter -> enrichment ->
// Perspective tables (engine/perspective_engine.js) -> view of the view state -> grid.

import { api, error_text } from "./api.js";
import { register, get_config } from "./register.js";
import { normalize_async } from "./adapter/normalize.js";
import { keep_raw, raw_data_cache } from "./adapter/raw_data.js";
import { enrich_batches, apply_enrichment } from "./adapter/enrich.js";
import {
	get_engine,
	warm_up,
	schedule_dispose,
	cancel_dispose,
	engine_ready,
	ReportSession,
} from "./engine/perspective_engine.js";
import { fold_all, toggle_tree_node } from "./engine/view_config.js";
import { default_state, sanitize, reconcile } from "./state/view_state.js";
import { decode_state, make_url_updater } from "./state/url.js";
import { sanitize_groups } from "./state/column_groups.js";
import { sanitize_dashboard } from "./state/dashboard_state.js";
import { sanitize_features, server_config, restrict_state, allowed_modes, allowed_cards } from "./state/features.js";
import { open_column_groups } from "./components/column_groups_dialog.js";
import { load_report_settings, MissingFiltersError } from "./filters/report_filters.js";
import { CriteriaBar } from "./filters/criteria.js";
import { install_facade, make_facade } from "./filters/facade.js";
import { make_formatter } from "./format.js";
import { GridView } from "./views/grid_view.js";
import { PivotView } from "./views/pivot_view.js";
import { PivotBar } from "./components/pivot_bar.js";
import { open_pivot_drill, DRILL_LIMIT } from "./components/pivot_drill.js";
import { StateOverlay } from "./components/states.js";
import { Header } from "./components/header.js";
import { Toolbar } from "./components/toolbar.js";
import { StatusBar } from "./components/status_bar.js";
import { Summary } from "./components/summary.js";
import { GroupPanel } from "./components/group_panel.js";
import { TreeLevel } from "./components/tree_level.js";
import { SidePanel } from "./components/side_panel.js";
import { HeaderCells } from "./components/header_cells.js";
import * as popover from "./components/popover.js";
import * as set_filter from "./components/set_filter.js";
import * as chart_config from "./engine/chart_config.js";
import * as dashboard_state from "./state/dashboard_state.js";
import { ViewControls } from "./view_controls.js";
import { NoticeBar, describe_notices } from "./components/notices.js";
import { icons } from "./components/icons.js";
import { esc, fmt_int, session_lang, settings_saver, load_bundle } from "./util.js";
import { ERROR_TITLES } from "./host/error_titles.js";
import { PagesHost } from "./host/pages_host.js";
import { SidePanelRoom } from "./components/side_panel_room.js";
import { ExportFlow } from "./host/export_flow.js";
import { DebugHooks } from "./host/debug_hooks.js";
import { make_row_details } from "./host/row_details_host.js";
import { SavedViewsHost } from "./host/saved_views_host.js";
import { RangeHost } from "./host/range_host.js";
import { Drawer } from "./components/drawer.js";
import { HeaderA } from "./components/header_a.js";
import { HeaderC } from "./components/header_c.js";
import { make_layout_switch } from "./components/layout_switch.js";
import { TrialLayout, LAYOUTS } from "./layouts/layout.js";

const RESERVED_PARAMS = new Set(["rv", "view", "prepared_report_name"]);
// Local preferences of this browser (the density; the theme is Desk's own, ADR-022).
const DENSITY_KEY = "report_view:density";
// A change of the report's filters runs it again after this much quiet (ms), as query-report.
const RUN_DEBOUNCE_MS = 300;

// a print from another view waits for its sheets to come back from the print root (afterprint)
const PRINT_NOW_WAIT_MS = 120000;
const PRINT_NOW_STEP_MS = 250;

// the frame of the table or the pages fits the window: never shorter than this; the room
// left under it on the standard page, and under it above a trial layout's bottom bar (px)
const MIN_FRAME_HEIGHT_PX = 420;
const ROOM_UNDER_FRAME_PX = 16;
const ROOM_ABOVE_BOTTOM_BAR_PX = 8;

function read_pref(key) {
	try {
		return window.localStorage.getItem(key);
	} catch {
		return null;
	}
}

function write_pref(key, value) {
	try {
		window.localStorage.setItem(key, value);
	} catch {
		// storage disabled: the choice lasts for this page only
	}
}


function query_report_url(name, filters) {
	const params = new URLSearchParams();
	for (const [k, v] of Object.entries(filters || {})) {
		if (v === null || v === undefined || v === "") continue;
		params.set(k, Array.isArray(v) ? JSON.stringify(v) : String(v));
	}
	const q = params.toString();
	return `/desk/query-report/${encodeURIComponent(name)}${q ? `?${q}` : ""}`;
}

export class ReportViewPage {
	/**
	 * @param {HTMLElement} wrapper the Desk page
	 * @param {object} [options] {layout: "a" | "c"}: one of the trial layouts (ADR-025) on its
	 *   own page (report-view-a, report-view-c); none: the standard page, as it always was
	 */
	constructor(wrapper, options = {}) {
		this.wrapper = wrapper;
		this.layout = LAYOUTS.includes(options?.layout) ? options.layout : "classic";
		// the page the links of this page lead back to (a drill's «Open in Report View»)
		this.page_route = this.layout === "classic" ? "report-view" : `report-view-${this.layout}`;
		this.page = wrapper.page;
		this.rtl = frappe.utils.is_rtl();
		this.facade = make_facade(this);
		// frappe.query_report.raw_data, rebuilt from the normalised rows on first read
		this.raw_cache = raw_data_cache();
		// the saved view applied goes into the link too (ADR-010, host/saved_views_host.js)
		this.update_url = make_url_updater(window, 300, () => this.url_view());
		this.run_token = 0;
		this.render_token = 0;
		this.session = null;
		this.opened = null;
		this.visible = false;
		this.density = read_pref(DENSITY_KEY) === "compact" ? "compact" : "comfortable";
		// what the report shows (Report View Settings, ADR-023): every tool until get_meta says
		this.features = sanitize_features(null);
		this.controls = new ViewControls(this);
		// the user settings of the pages and of the charts, saved after a burst of changes and
		// flushed when the page is left (flush_settings)
		this.pages_saver = settings_saver();
		this.charts_saver = settings_saver();
		this.make_dom();
		this.fit_height = this.fit_height.bind(this);
		// the window's size is listened to while the page is shown (show / hide)
		this.listen_window(true);
		// The server bar grows or shrinks with its note and filters: keep the grid in the window.
		this.resize_observer = new ResizeObserver(() => this.fit_height());
		this.resize_observer.observe(this.$(".rv-server"));
		$(wrapper).on("hide", () => this.hide());
	}

	make_dom() {
		const root = document.createElement("div");
		root.className = this.layout === "classic" ? "rv" : `rv rv-layout-${this.layout}`;
		root.dir = this.rtl ? "rtl" : "ltr";
		root.innerHTML = `
			<div class="rv-shell">
				<section class="rv-server" aria-label="${esc(__("Report criteria"))}">
					<div class="rv-filters"></div>
				</section>
				<div class="rv-message"></div>
				<div class="rv-summary-slot"></div>
				<div class="rv-toolbar-slot"></div>
				<div class="rv-charts-slot"></div>
				<div class="rv-gridwrap"><div class="rv-body"><div class="rv-grid"></div><div class="rv-grid rv-pivotgrid"></div><div class="rv-pages"></div></div></div>
			</div>`;
		this.page.main.get(0).replaceChildren(root);
		this.root = root;
		// Frappe's side panel (a link opened beside the page) keeps its room, not over the report
		this.side_room = new SidePanelRoom(root, () => {
			// the columns of the table and the Statement fit the width the report has now
			if (this.report && this.root.isConnected) this.render();
		});
		this.$ = (sel) => root.querySelector(sel);
		if (this.layout === "classic") {
			this.header = new Header({
				parent: this.page.page_actions.get(0),
				dir: root.dir,
				on_refresh: () => this.run(),
				on_density: (d) => this.set_density(d),
				on_export: () => this.export_xlsx(),
				on_print: () => this.print(),
				on_pdf: () => this.print_now("pdf"),
			});
		} else {
			// the trial layouts' head stands inside the page (ADR-025)
			const Head = this.layout === "a" ? HeaderA : HeaderC;
			this.header = new Head({
				page: this,
				parent: this.$(".rv-shell"),
				on_refresh: () => this.run(),
				on_mode: (mode) => this.set_mode(mode),
				on_print: () => this.print(),
			});
		}
		// «Design ▾»: the same report on the standard page or a trial layout (ADR-025)
		if (this.layout === "classic") this.header.el.querySelector(".rv-actions")?.prepend(make_layout_switch(this, "rv-btn"));
		else if (this.layout === "a") this.header.el.querySelector(".rv-ha-acts")?.prepend(make_layout_switch(this, "btn btn-default btn-sm"));
		else (this.header.bar || this.header.el).querySelector('[data-action="more"]')?.before(make_layout_switch(this, "rv-tb"));
		this.summary = new Summary({ parent: this.$(".rv-summary-slot") });
		this.$(".rv-summary-slot").replaceWith(this.summary.el);
		this.toolbar = new Toolbar({
			root,
			parent: this.$(".rv-toolbar-slot"),
			search: this.controls.search_host(),
			on_mode: (mode) => this.set_mode(mode),
		});
		this.$(".rv-toolbar-slot").replaceWith(this.toolbar.el);
		const wrap = this.$(".rv-gridwrap");
		const body = this.$(".rv-body");
		this.group_panel = new GroupPanel({
			parent: wrap,
			on_change: (by) => (this.state?.mode === "pivot" ? this.controls.set_pivot_rows(by) : this.controls.set_group(by)),
			groupable: (key) => (this.state?.mode === "pivot" ? this.controls.pivotable(key) : this.controls.groupable(key)),
			on_subtotals: (on) => this.set_subtotals(on),
			on_fold_all: (open) => this.fold_all(open),
			on_column_groups: () => open_column_groups(this.controls),
		});
		wrap.prepend(this.group_panel.el);
		// the level a report tree opens to (Frappe's «Set Level»), in the row groups bar; the
		// layouts and the Statement have their own (layouts/layout.js)
		this.tree_levels = [new TreeLevel(this, "rv-tl-gp")];
		this.group_panel.el.querySelector(".rv-gp-tools").prepend(this.tree_levels[0].el);
		this.pivot_bar = new PivotBar({
			parent: wrap,
			after: this.group_panel.el,
			on_change: (cols) => this.controls.set_pivot_cols(cols),
			allowed: (key) => this.controls.pivotable(key),
			on_row_moved: (key, at) => this.controls.move_pivot_dim(key, "cols", at),
		});
		this.overlay = new StateOverlay(wrap);
		// whatever the overlay shows next, the dimmed table of a reload is over
		for (const k of ["show", "hide", "loading"]) {
			const shown = this.overlay[k].bind(this.overlay);
			this.overlay[k] = (...a) => {
				this.root.classList.remove("rv-reloading");
				return shown(...a);
			};
		}
		this.notices = new NoticeBar({ parent: wrap, before: body });
		this.cells = new HeaderCells({
			kind: (key) => this.controls.kind(key),
			sort_of: (key) => this.controls.sort_of(key),
			filter_of: (key) => this.controls.filter_of(key),
			set_label: (key) => this.controls.set_label(key),
			draggable: (key) => this.features.grouping && this.controls.groupable(key),
			on_sort: (key) => this.controls.toggle_sort(key),
			on_menu: (key, anchor) => this.controls.open_column_menu(key, anchor),
			on_filter: (key, f) => this.controls.set_filter(key, f),
			on_set: (key, anchor) => this.controls.open_set(key, anchor),
		});
		this.grid = new GridView({
			parent: this.$(".rv-grid"),
			rtl: this.rtl,
			cells: this.cells,
			on_tree_toggle: (rid) => this.toggle_tree(rid),
			on_fold_changed: (expanded) => this.save_fold(expanded),
			on_column_resized: (key, width) => this.save_width(key, width),
			on_row_details: (at) => this.row_details.open(at),
		});
		// the button in the first column of a row: its details (Report View Settings, ADR-023)
		this.row_details = make_row_details(this);
		// a range of cells: status bar, context menu, copy, chart, drill (host/range_host.js)
		this.setup_range();
		this.pivot = new PivotView({
			parent: this.$(".rv-pivotgrid"),
			rtl: this.rtl,
			fold: (opened, change) => this.session.fold_pivot(opened, change),
			on_cell: (cell) => this.open_pivot_cell(cell),
		});
		this.pivot_token = 0;
		this.pivot_opened = null;
		// The Pages view and its bundle load on first use (report_view_pages.bundle.js).
		this.pages_view = null;
		this.pages_stub = {
			show: async (args) => {
				const view = await this.load_pages();
				if (this.state?.mode === "pages" && this.opened === args.opened) await view.show(args);
			},
			destroy: () => {},
			prefetch: () => this.load_pages().then((v) => v.prefetch()),
			print: () => {},
		};
		// Its settings, options and letter head are asked for when the tab is about to be used.
		const warm = (e) => {
			if (e.target.closest?.('[data-mode="pages"]') && this.report && this.meta?.perms?.can_print) {
				Promise.resolve(this.pages.prefetch()).catch(() => {});
			}
		};
		this.toolbar.el.addEventListener("pointerover", warm);
		this.toolbar.el.addEventListener("focusin", warm);
		this.side = new SidePanel({ body, host: this.controls.side_host() });
		this.status = new StatusBar({ parent: wrap });
		// the «Views» menu of the head (ADR-010)
		this.make_views_menu();
		// the trial layouts place the parts they keep and add their own (layouts/layout.js)
		if (this.layout !== "classic") this.shell = new TrialLayout(this);
		this.apply_density();
		// the report's Report View Settings, for whoever may change them (the trial layouts: in their ⋯)
		if (this.layout === "classic" && (frappe.user?.has_role?.("System Manager") || frappe.user?.has_role?.("Report View Manager")) && this.page.add_menu_item) {
			this.page.add_menu_item(__("Report View settings"), () => this.open_settings());
		}
	}

	/** The report's Report View Settings: the record, or a new one filled from the shipped file. */
	async open_settings() {
		const name = this.report_name;
		if (!name) return;
		if (await frappe.db.exists("Report View Settings", name)) frappe.set_route("Form", "Report View Settings", name);
		else frappe.new_doc("Report View Settings", { report: name });
	}

	/** The views the report offers now (its settings, the print permission). */
	modes() {
		const modes = allowed_modes(this.features, Boolean(this.meta?.perms?.can_print));
		// the Statement is a view of the trial layouts only (ADR-026)
		return this.layout === "classic" ? modes.filter((m) => m !== "statement") : modes;
	}

	/** The view state held to the report's settings (a view or a tool turned off). */
	restrict() {
		restrict_state(this.state, this.features, { can_print: Boolean(this.meta?.perms?.can_print), default_mode: this.config?.default_mode });
	}

	/** The Pages view once its bundle is loaded, else what stands for it until then. */
	get pages() {
		return this.pages_view || this.pages_stub;
	}

	async load_pages() {
		if (!this.pages_view) {
			const PagesView = await load_bundle("report_view_pages.bundle.js", "PagesView");
			this.pages_view ||= new PagesView({ parent: this.$(".rv-pages"), root: this.root, rtl: this.rtl, host: this });
		}
		return this.pages_view;
	}

	/**
	 * A change of the view state from a control of the page: the controls follow at once,
	 * then the new view is opened (render) and the URL written.
	 * @param {(state: object) => void} fn mutates this.state
	 */
	change(fn) {
		if (!this.state) return;
		fn(this.state);
		this.restrict();
		this.refresh_controls();
		this.render();
	}

	// The user's column groups of this report, kept in Frappe's user settings (per user,
	// per report) until saved views exist. A link with its own groups (rv) wins.
	user_settings_key() {
		return `Report View:${this.report_name}`;
	}

	async load_user_groups() {
		if (!frappe.model?.user_settings?.get) return;
		try {
			const saved = (await frappe.model.user_settings.get(this.user_settings_key()))?.column_groups;
			const groups = sanitize_groups(saved?.groups);
			if (!groups) return;
			this.state.columns.groups = groups;
			if (Array.isArray(saved.order)) this.state.columns.order = saved.order.filter((k) => typeof k === "string");
		} catch {
			// no saved groups: the report's own
		}
	}

	// The user's charts dashboard of this report (cards and slicers; the cross-filter of a
	// click is not kept), in the same user settings. A link with its own dashboard (rv) wins.
	async load_user_charts() {
		if (!frappe.model?.user_settings?.get) return;
		try {
			const saved = sanitize_dashboard((await frappe.model.user_settings.get(this.user_settings_key()))?.charts);
			if (saved) this.state.charts = { ...saved, cross: null };
		} catch {
			// no saved dashboard: the report's default
		}
	}

	save_user_charts(dashboard) {
		// One request after a burst of changes (ticking slicer values one by one).
		this.charts_saver.save(this.user_settings_key(), "charts", dashboard ? { ...dashboard, cross: null } : null);
	}

	save_user_groups(groups) {
		if (!frappe.model?.user_settings?.save) return;
		frappe.model.user_settings.save(
			this.user_settings_key(),
			"column_groups",
			groups ? { groups, order: this.state.columns.order } : null
		);
	}

	// Controls that show the view state: facets, header cells, group panel, side panel.
	/** Every tree level control shows the level the tree opens to now. */
	refresh_tree_levels() {
		for (const t of this.tree_levels || []) t.update();
	}

	refresh_controls() {
		if (!this.state) return;
		this.apply_mode();
		this.refresh_tree_levels();
		this.shell?.refresh();
		this.toolbar.search.refresh();
		this.cells.refresh();
		this.side.refresh();
		const pivot = this.state.mode === "pivot" ? this.controls.pivot() : null;
		this.pivot_bar.show(Boolean(pivot));
		if (pivot) {
			const labels = Object.fromEntries([...pivot.rows, ...pivot.cols].map((k) => [k, this.controls.dim_title(k)]));
			this.group_panel.set({
				by: pivot.rows,
				labels,
				foldable: pivot.rows.length > 1,
				subtotals: false,
				hierarchical: false,
				pivot: { cols: pivot.cols, on_column: (key, at) => this.controls.move_pivot_dim(key, "rows", at) },
				features: this.features,
			});
			this.pivot_bar.set({
				cols: pivot.cols,
				rows: pivot.rows,
				labels,
				values: pivot.values.map((v) => this.controls.value_title(v)).join(__(", ")),
				// a balance report nets each account in the table; the pivot adds the two sides apart
				gross: this.config?.summary?.kind === "balance_pairs" && pivot.values.some((v) => !v.minus && (this.config.summary.pairs || []).some((p) => [p.debit, p.credit, p.debit_column, p.credit_column].includes(v.key))),
			});
			return;
		}
		this.group_panel.set({
			by: this.state.group.by,
			labels: Object.fromEntries(this.state.group.by.map((k) => [k, this.controls.title(k)])),
			foldable: Boolean(this.result && this.result.mode !== "flat"),
			subtotals: this.state.group.subtotals !== false,
			hierarchical: Boolean(this.result && this.result.mode !== "flat"),
			features: this.features,
		});
	}

	// View switcher: the table, the pivot or the charts.
	apply_mode() {
		const mode = this.state?.mode || "grid";
		this.root.classList.toggle("rv-mode-charts", mode === "charts");
		this.root.classList.toggle("rv-mode-pivot", mode === "pivot");
		this.root.classList.toggle("rv-mode-pages", mode === "pages");
		this.root.classList.toggle("rv-mode-statement", mode === "statement");
		// what stands over the frame changes with the view (a trial layout hides the summary in
		// some; the pages fit the window from where they start): its height is measured again
		this.fit_height();
		this.toolbar.set_mode(mode);
		this.header.set_mode(mode);
	}

	set_mode(mode) {
		if (!this.state || this.state.mode === mode) return;
		// a view the report does not offer (its settings, the print permission)
		if (!this.modes().includes(mode)) return;
		this.change((s) => {
			s.mode = mode;
		});
	}

	// The Print action of the page head: the pages, where the print button is (ADR-014).
	print() {
		return this.print_now("print");
	}

	/**
	 * Prints the report, or makes its PDF, at once from any view (the owner, 2026-11-15): on
	 * the Pages the pages shown; elsewhere the pages are drawn out of sight with the person's
	 * print settings (their saved setup), from what the view shows (the Statement's own
	 * columns too), and the view stays. A failure is said in Frappe's dialog (output.js).
	 * @param {"print"|"pdf"} kind
	 */
	async print_now(kind = "print") {
		if (!this.state || !this.report || !this.modes().includes("pages")) return;
		// one print at a time: a second press is told, not dropped silently
		if (this.printing_now) return frappe.show_alert({ message: __("A print is being prepared"), indicator: "orange" }, 3);
		const pdf = kind === "pdf";
		if (this.state.mode === "pages") {
			const v = this.pages;
			return v.guard(() => (pdf ? v.pdf() : v.print()));
		}
		this.printing_now = true;
		const session = this.session;
		const shown = this.statement_state();
		let own = null;
		let view = null;
		if (pdf) frappe.show_alert({ message: __("Making the PDF… it downloads when it is ready."), indicator: "blue" }, 6);
		try {
			// the rows of the view on screen (the table, the Statement); the pivot and the charts
			// read their own: a view of the rows is opened for the pages
			let opened = this.opened;
			if (!opened?.view) {
				own = await session.open(shown, "grid", session.spec_of(shown));
				opened = own;
			}
			view = await this.load_pages();
			this.root.classList.add("rv-print-offstage");
			await view.show({ report: this.report, opened, session, state: shown, config: this.config, fmt: this.formatter });
			await (pdf ? view.pdf() : view.print());
			// the sheets come back from the print root on afterprint (or its fallback)
			for (let waited = 0; view.printing && waited < PRINT_NOW_WAIT_MS; waited += PRINT_NOW_STEP_MS) {
				await new Promise((r) => setTimeout(r, PRINT_NOW_STEP_MS));
			}
		} catch (e) {
			frappe.msgprint({ title: __("Nothing was printed"), message: esc(error_text(e)), indicator: "red" });
		} finally {
			this.root.classList.remove("rv-print-offstage");
			// the pages drawn for this print go, unless the person opened the Pages meanwhile
			if (view && this.state?.mode !== "pages") view.destroy();
			if (own && session === this.session) await session.close_view(own).catch(() => {});
			this.printing_now = false;
		}
	}

	// The user changed the chart (type, dimension, measures): only the chart's view is opened again.
	set_chart(chart) {
		if (!this.state || !this.features.charts) return;
		if (chart) chart = { ...chart, cards: allowed_cards(chart.cards, this.features.chart_types) };
		this.state.charts = chart;
		this.save_user_charts(chart);
		this.update_url(this.last_filters, this.state, default_state(this.config));
		if (this.charts) this.charts.refresh().catch((e) => this.show_error(e));
	}

	// The user changed the pivot (rows, columns, values): only the pivot's views are opened again.
	set_pivot(pivot, mode = null) {
		if (!this.state || !this.features.pivot) return;
		if (mode && this.state.mode !== mode) {
			this.change((s) => {
				s.pivot = pivot;
				s.mode = mode;
			});
			return;
		}
		this.state.pivot = pivot;
		this.refresh_controls();
		this.update_url(this.last_filters, this.state, default_state(this.config));
		if (this.state.mode === "pivot" && this.session && this.opened) this.show_pivot(this.session).catch((e) => this.show_error(e));
	}

	/**
	 * Pivot mode (docs/architecture.md §11.1 #67): the pivot's two views are opened, swapped
	 * into the pivot table, then the previous ones are deleted. A newer call supersedes this one.
	 */
	async show_pivot(session) {
		const token = ++this.pivot_token;
		const pivot = this.controls.pivot();
		if (!pivot) return;
		const opened = await session.open_pivot(this.state, pivot);
		if (!opened) return;
		if (token !== this.pivot_token || session !== this.session || this.state.mode !== "pivot") {
			await session.close_pivot(opened);
			return;
		}
		const previous = this.pivot_opened;
		this.pivot_opened = opened;
		this.notices.show(describe_notices([...(this.opened?.post.notices || []), ...opened.post.notices], this.report.columns));
		try {
			await this.pivot.show({
				opened,
				report: this.report,
				state: this.state,
				config: this.config,
				controls: this.controls,
				fmt: this.formatter,
			});
		} finally {
			if (previous) await session.close_pivot(previous);
		}
	}

	/** Leaves pivot mode: the pivot table goes, its views are deleted. */
	async close_pivot() {
		this.pivot_token += 1;
		const opened = this.pivot_opened;
		this.pivot_opened = null;
		this.pivot.destroy();
		if (opened && this.session) await this.session.close_pivot(opened);
	}

	// A pivot cell was pressed: the report rows behind it (a temporary view, deleted at once).
	open_pivot_cell(cell) {
		const session = this.session;
		if (!session || cell.opened !== this.pivot_opened) return;
		const label_key = this.controls.label_key();
		const label = this.controls.column(label_key);
		const parts = this.config?.tree?.name_key ? this.config.tree : null;
		const column = this.controls.column(cell.value.key);
		const fmt = this.formatter;
		open_pivot_drill({
			root: this.root,
			cell,
			load: () => session.pivot_drill(cell.opened, cell.row_path, cell.col_values, cell.value, label_key, DRILL_LIMIT),
			row_of: (rid) => session.rows_by_rid.get(rid) || null,
			label_html: (row) => {
				if (parts && row[parts.name_key]) {
					const no = parts.number_key && row[parts.number_key] ? `<bdi class="rv-accno">${esc(row[parts.number_key])}</bdi>` : "";
					return `${no}${esc(row[parts.name_key])}`;
				}
				return label ? fmt.caption_html(label, row) || esc(__("Not Set")) : "";
			},
			value_of: (row) => ({ html: fmt.value_html(column, { ...row, __kind: "group" }), sign: fmt.sign_of(column, row) }),
		});
	}

	// The Charts view and ECharts load on first use (report_view_charts.bundle.js).
	async show_charts(session) {
		if (!this.charts) {
			await load_bundle("report_view_charts.bundle.js", "ChartsView");
			if (!this.charts) {
				this.charts = new report_view.ChartsView({
					parent: this.$(".rv-charts-slot"),
					root: this.root,
					rtl: this.rtl,
					on_change: (chart) => this.set_chart(chart),
				});
			}
		}
		if (session !== this.session || this.state.mode !== "charts") return;
		await this.charts.show({ session, report: this.report, state: this.state, config: this.config, controls: this.controls });
	}

	async close_charts() {
		if (this.charts) await this.charts.close();
	}

	/** The window's resize, listened to only while the page is shown. */
	listen_window(on) {
		if (Boolean(this.window_listening) === on) return;
		this.window_listening = on;
		if (on) {
			window.addEventListener("resize", this.fit_height);
		} else {
			window.removeEventListener("resize", this.fit_height);
		}
	}

	/** Writes the user settings still waiting for their burst to end (leaving the page; the tests). */
	flush_settings() {
		return Promise.all([this.pages_saver.flush(), this.charts_saver.flush()]);
	}

	// Theme: Desk's own (ADR-022). Frappe's variables follow <html data-theme> (the resolved
	// light/dark value, also in "automatic" mode) and the tokens are made of them: the page
	// follows the system's theme by itself and has no switch of its own (the owner, 2026-11-15).

	apply_density() {
		// the density switch turned off (Report View Settings): comfortable
		const density = this.features.density ? this.density : "comfortable";
		this.root.classList.toggle("compact", density === "compact");
		this.header.set_density(density);
		if (this.state) this.state.ui.density = density;
	}

	set_density(density) {
		if (density === this.density || !this.features.density) return;
		this.density = density;
		write_pref(DENSITY_KEY, density);
		this.apply_density();
		this.fit_height();
		this.render();
	}

	// The grid is as tall as the window below Desk's sticky bars: the criteria and the
	// summary scroll away above it, and the report then has the whole screen. On small
	// screens it keeps a minimum height.
	// Asked by several observers while the page builds: one measure per frame, at the frame,
	// instead of a forced layout in the middle of the work for each of them.
	fit_height() {
		if (this._fit_frame) return;
		this._fit_frame = requestAnimationFrame(() => {
			this._fit_frame = 0;
			this.measure_height();
		});
	}

	measure_height() {
		const wrap = this.$(".rv-gridwrap");
		if (!wrap || !wrap.isConnected) return;
		let sticky = 0;
		for (const el of document.querySelectorAll(".navbar, .page-head")) {
			const pos = getComputedStyle(el).position;
			if (pos === "sticky" || pos === "fixed") sticky = Math.max(sticky, el.getBoundingClientRect().bottom);
		}
		// a trial layout's head stands in the page: the frame starts under it, its bottom bar on
		// screen; the pages too (their floating bar at the foot of the sheets, as on Frappe's
		// print page), on every page
		const in_view = this.shell || this.root.classList.contains("rv-mode-pages");
		const top = in_view ? Math.max(sticky, wrap.getBoundingClientRect().top + window.scrollY) : sticky;
		const under = this.shell ? ROOM_ABOVE_BOTTOM_BAR_PX + this.shell.below_grid() : ROOM_UNDER_FRAME_PX;
		const h = Math.max(MIN_FRAME_HEIGHT_PX, Math.round(window.innerHeight - Math.max(0, top) - under));
		wrap.style.height = `${h}px`;
	}

	// Filters changed: the report runs again by itself, as on query-report (debounced).
	on_filters_changed() {
		this.shell?.refresh_filters();
		this.schedule_run();
	}

	request_refresh() {
		this.schedule_run();
	}

	show() {
		this.restore_facade = install_facade(this);
		this.visible = true;
		this.listen_window(true);
		cancel_dispose();
		const name = frappe.get_route()[1];
		if (!name) {
			this.overlay.show({ kind: "error", icon: "!", tone: "err", title: __("Report not found") });
			return;
		}
		if (name !== this.report_name) {
			this.load(name);
		} else if (frappe.route_options && this.filters) {
			const options = frappe.route_options;
			frappe.route_options = null;
			this.filters.set_route_values(options).then(() => this.run());
		} else if (this.report && !this.session) {
			this.reopen();
		}
	}

	// Leaving the page: every view and table is deleted now; the worker is terminated if the
	// user does not come back within a minute (docs/architecture.md §8أ.3).
	hide() {
		popover.close_popover();
		if (this.restore_facade) this.restore_facade();
		this.restore_facade = null;
		this.visible = false;
		this.listen_window(false);
		// a change made just before leaving is saved now, not lost with the timer
		this.flush_settings();
		this.close_session()
			.catch((e) => frappe.show_alert?.({ message: __("Report View could not close the report's tables: {0}", [error_text(e)]), indicator: "orange" }))
			.finally(() => schedule_dispose());
	}

	/** Deletes the main view and the tables of the current result (views first). */
	async close_session() {
		const session = this.session;
		this.session = null;
		this.opened = null;
		this.result = null;
		this.render_token += 1;
		this.grid.destroy();
		this.notices.show(null);
		// a drill and a range chart read the views of this result
		this.drill?.close();
		this.range_chart?.close();
		await this.close_charts();
		// The pivot's views go with the tables of the session.
		this.pivot_token += 1;
		this.pivot_opened = null;
		this.pivot.destroy();
		this.pages.destroy();
		if (session) await session.close();
	}

	/** Loads the normalized report into Perspective tables (explicit schema, in batches). */
	async open_session(token) {
		const { handles } = await get_engine();
		const session = await ReportSession.create(handles, this.report, {
			locale: session_lang(),
			quick_filters: this.config?.quick_filters || [],
		});
		if (token !== this.run_token || !this.visible || this.session) {
			await session.close();
			return;
		}
		this.session = session;
	}

	// The first run of a page loads the engine (worker and WASM): the loading state says so.
	show_loading() {
		// a trial layout keeps what it shows while the next result comes: dimmed, a line moving
		if (this.shell && this.opened && engine_ready()) {
			this.root.classList.add("rv-reloading");
			return;
		}
		this.overlay.loading(engine_ready() ? "" : __("Preparing the engine…"));
		this.show_summary("loading");
	}

	// Back on the page with the same report: its tables were deleted on leaving.
	async reopen() {
		const token = this.run_token;
		this.show_loading();
		try {
			await this.open_session(token);
			if (token === this.run_token) await this.render();
		} catch (e) {
			if (token === this.run_token) this.show_error(e);
		}
	}

	async load(name) {
		this.report_name = name;
		this.report = null;
		this.raw_kept = null;
		this.raw_report = null;
		this.run_token += 1;
		warm_up();
		await this.close_session();
		this.page.set_title(__(name));
		this.header.set_report({ can_export: false, can_print: false });
		this.reset_views();
		this.toolbar.set_report({ can_print: false });
		this.show_loading();
		const route_options = frappe.route_options || {};
		frappe.route_options = null;
		try {
			this.meta = await api.get_meta(name);
			this.report_settings = await load_report_settings(name, this.meta.script);
			if (this.meta.include_js?.length) await frappe.require(this.meta.include_js);
		} catch (e) {
			this.show_error(e);
			return;
		}
		if (this.meta.settings && this.meta.settings.enabled === false) {
			this.overlay.show({
				kind: "disabled",
				icon: "i",
				title: __("This report is not enabled in Report View"),
				actions: [{ label: __("Open standard report"), href: query_report_url(name, {}) }],
			});
			return;
		}
		const can_print = Boolean(this.meta.perms?.can_print);
		this.features = sanitize_features(this.meta.settings?.features);
		this.config = server_config(get_config(name), this.meta.settings, this.features, can_print);
		// the trial layouts open with a group's sums on its own row (Grid.dc.html, ADR-025)
		if (this.layout !== "classic") this.config.subtotals_default = false;
		const f = this.features;
		this.header.set_report({ can_export: Boolean(this.meta.perms?.can_export), can_print, features: f });
		this.toolbar.set_report({ can_print, modes: this.modes(), search: f.quick_search });
		this.shell?.set_report();
		this.cells.floating = f.column_filters;
		// the trial layouts keep the row of column filters behind a toggle of their toolbar
		if (this.shell) this.cells.floating = f.column_filters && this.shell.filter_row;
		this.row_details.configure(this.meta);
		this.configure_range(this.meta);
		this.status.set_hint(f.range_selection);
		this.apply_density();
		if (frappe.breadcrumbs && this.meta.report?.module) frappe.breadcrumbs.add(this.meta.report.module);

		const params = new URLSearchParams(window.location.search);
		const from_url = decode_state(params.get("rv"));
		// the saved view of the link (?view=) or the default one (ADR-010); a link's rv wins
		const from_view = await this.open_linked_view(params, from_url);
		this.state = sanitize(from_url || from_view || default_state(this.config), this.config);
		// a saved view holds its own column groups and dashboard
		if (!from_url?.columns?.groups && !from_view) await this.load_user_groups();
		if (!from_url?.charts && !from_view) await this.load_user_charts();
		this.state.ui.density = this.density;
		// A view or a tool the report does not offer (the pages need the print permission; the
		// rest its Report View Settings, ADR-023): a link that asks for it opens the default.
		this.restrict();
		this.prepared_report_name = route_options.prepared_report_name || null;

		this.criteria = new CriteriaBar({
			root: this.root,
			parent: this.$(".rv-filters"),
			host: this,
			defs: this.report_settings.filters || [],
			period: this.config.period,
			on_change: () => this.on_filters_changed(),
		});
		this.filters = this.criteria.filters;
		this.shell?.set_criteria(this.criteria);
		this.cells.clear();
		// the link's filters over the saved view's (a view that keeps its filters)
		const filter_options = {
			...(from_view ? this.view_filter_values() : {}),
			...Object.fromEntries(Object.entries(route_options).filter(([k]) => !RESERVED_PARAMS.has(k))),
		};
		const refused = await this.filters.set_route_values(filter_options);
		// a link's value the user may not see is dropped by its control: said, not silent
		for (const r of refused || []) {
			frappe.show_alert({ message: __("{0} «{1}» is not open to you: it was left out.", [__(r.label), r.value]), indicator: "orange" }, 8);
		}
		this.criteria.refresh();
		this.refresh_controls();
		this.fit_height();

		if (typeof this.report_settings.onload === "function") {
			this.filters._no_refresh = true;
			try {
				this.report_settings.onload(this.facade);
			} finally {
				this.filters._no_refresh = false;
			}
		}
		await this.run();
	}

	schedule_run() {
		clearTimeout(this._run_timer);
		if (this._runs_held) {
			this._run_wanted = true;
			return;
		}
		this._run_timer = setTimeout(() => this.run(), RUN_DEBOUNCE_MS);
	}

	// Several filters written as one change (the period: fiscal year, then the dates):
	// no run in between, one run after if any of them asked for it.
	async hold_runs(job) {
		this._runs_held = true;
		this._run_wanted = false;
		try {
			await job();
		} finally {
			this._runs_held = false;
			if (this._run_wanted) this.schedule_run();
		}
	}

	async run() {
		clearTimeout(this._run_timer);
		if (!this.filters) return;
		this.shell?.refresh_filters();
		const token = ++this.run_token;
		let values;
		try {
			values = this.filters.get_values(true);
		} catch (e) {
			if (e instanceof MissingFiltersError) {
				this.status.clear();
				this.overlay.show({
					kind: "missing_filters",
					icon: "!",
					tone: "warn",
					title: __("Please set filters"),
					text: e.labels.join(", "),
				});
				return;
			}
			throw e;
		}
		this.last_filters = values;
		this.show_loading();
		this.status.clear();
		try {
			const res = await api.run(this.report_name, values, this.filters.js_filters(), this.prepared_report_name, null, true);
			if (token !== this.run_token) return;
			await this.handle_response(res.message, res.server_messages, values, token);
		} catch (e) {
			if (token === this.run_token) this.show_error(e);
		} finally {
			if (token === this.run_token && typeof this.report_settings.after_refresh === "function") {
				this.report_settings.after_refresh(this.facade);
			}
		}
	}

	/**
	 * A prepared report queued for these filters: Frappe says when it is done (realtime
	 * `report_processed`, to its owner), and the report runs again; no polling. A new run, or
	 * leaving the page's report, drops the wait.
	 */
	wait_prepared(name, token) {
		if (this.prepared_wait) {
			frappe.realtime?.off?.("report_processed", this.prepared_wait);
			this.prepared_wait = null;
		}
		if (!name || !frappe.realtime?.on) return;
		this.prepared_wait = (data) => {
			if (data?.name !== name) return;
			frappe.realtime.off("report_processed", this.prepared_wait);
			this.prepared_wait = null;
			if (token === this.run_token) this.run();
		};
		frappe.realtime.on("report_processed", this.prepared_wait);
	}

	async handle_response(res, server_messages, values, token) {
		const status = res?.status;
		if (status === "too_large" || status === "prepared_pending" || status === "prepared_missing" || status === "prepared_error") {
			this.report = null;
			await this.close_session();
		}
		this.wait_prepared(status === "prepared_pending" ? res.prepared_report_name : null, token);
		if (status === "prepared_error") {
			this.overlay.show({
				kind: status,
				icon: "!",
				tone: "error",
				title: __("The prepared report failed"),
				text: res.message || "",
				actions: [
					{ label: __("Try again"), primary: true, action: () => this.run() },
					{ label: __("Open standard report"), href: query_report_url(this.report_name, values) },
				],
			});
			return;
		}
		if (status === "too_large") {
			this.overlay.show({
				kind: "too_large",
				icon: "!",
				tone: "warn",
				title: __("Too many rows for Report View"),
				text: __("The report returned {0} rows; the limit is {1}. Narrow the filters or open the standard report.", [
					fmt_int(res.row_count),
					fmt_int(res.limit),
				]),
				actions: [{ label: __("Open standard report"), href: query_report_url(this.report_name, values) }],
			});
			return;
		}
		if (status === "prepared_pending" || status === "prepared_missing") {
			const pending = status === "prepared_pending";
			this.overlay.show({
				kind: status,
				icon: "…",
				tone: "warn",
				title: pending
					? __("The report is being prepared in the background")
					: __("No prepared result for these filters"),
				text: pending
					? __("It opens here by itself when it is ready; you can leave this page meanwhile.")
					: __("Generate it from the standard report page, then come back."),
				actions: [
					{ label: __("Try again"), primary: true, action: () => this.run() },
					{ label: __("Open standard report"), href: query_report_url(this.report_name, values) },
				],
			});
			return;
		}

		const kept = keep_raw(res.raw);
		const report = await normalize_async(
			{
				raw: res.raw,
				filters: values,
				report_settings: this.report_settings,
				register: this.config,
				server_messages,
			},
			{ translate: __ }
		);
		// the raw rows are not kept next to their normalised copy (the answer is dropped with
		// this call): raw_data rebuilds them from the normalised rows
		if (token !== this.run_token) return;
		this.raw_kept = kept;
		this.raw_report = report;
		report.__report_type = this.meta.report?.report_type;
		await this.enrich(report);
		if (token !== this.run_token) return;
		// A new result: the views and tables of the previous one go first.
		await this.close_session();
		if (token !== this.run_token) return;
		this.report = report;
		this.shell?.ran();
		// the columns of a saved view found again in this result (§7.3), then the rest dropped
		this.rebind_view(report);
		reconcile(this.state, report.columns);
		this.shell?.default_columns(report);
		this.formatter = make_formatter({ report_settings: this.report_settings, columns: report.columns });
		await this.open_session(token);
		if (token !== this.run_token) return;
		this.$(".rv-message").innerHTML = report.message ? frappe.dom.remove_script_and_style(String(report.message)) : "";
		await this.render();
	}

	async enrich(report) {
		const rules = this.meta.settings?.enrich_rules || [];
		for (const rule of rules) {
			const source = report.columns.find((c) => c.key === rule.source_column);
			if (!source || source.link?.kind !== "static" || !rule.fields?.length) continue;
			const values = {};
			const field_meta = {};
			let fields = [...rule.fields];
			try {
				for (const names of enrich_batches(report, rule.source_column)) {
					const r = await api.enrich(this.report_name, rule.source_column, rule.link_doctype, names, fields);
					Object.assign(values, r.rows || {});
					Object.assign(field_meta, r.fields || {});
					const dropped = new Set(r.dropped_fields || []);
					fields = fields.filter((f) => !dropped.has(f));
				}
			} catch (e) {
				frappe.show_alert({ message: __("Extra columns could not be loaded: {0}", [error_text(e)]), indicator: "orange" });
				continue;
			}
			apply_enrichment(report, rule, values, fields, (f) => __(frappe.unscrub(f)), field_meta);
		}
	}

	/**
	 * The state the table reads. On the Statement with columns of its own
	 * (state.columns.statement, chosen and ordered from its head): those columns in that order
	 * after the label, the others hidden; the table's own choice of columns stays as it was.
	 */
	statement_state() {
		const s = this.state;
		const own = s?.mode === "statement" && Array.isArray(s.columns?.statement) ? s.columns.statement : null;
		if (!own || !this.report) return s;
		const label = this.controls.label_key();
		const keys = new Set(this.report.columns.filter((c) => !c.hidden).map((c) => c.key));
		const list = own.filter((k) => keys.has(k) && k !== label);
		const hidden = this.report.columns.filter((c) => c.key !== label && !list.includes(c.key)).map((c) => c.key);
		return { ...s, columns: { ...s.columns, hidden, order: [label, ...list], pinned: { start: [], end: [] } } };
	}

	// A view state change: the new view is opened, swapped into the grid, then the old one
	// is deleted (no flicker). A newer render() supersedes this one.
	async render() {
		try {
			await this.render_view();
		} catch (e) {
			this.show_error(e);
		}
		// a node opened or closed by hand, a new report: the level shown follows
		this.refresh_tree_levels();
	}

	async render_view() {
		if (!this.report) return;
		const report = this.report;
		const session = this.session;
		// a trial layout: a report of summary rows only (Opening, Total) has no rows to show either
		const nothing = this.shell ? !report.rows.some((r) => r.__kind === "data") : !report.rows.length;
		if (nothing) {
			await this.close_charts();
			await this.close_pivot();
			this.pages.destroy();
			this.grid.destroy();
			this.notices.show(null);
			const notes = report.notices.filter((n) => n.code === "SERVER_MESSAGE").map((n) => n.detail);
			this.overlay.show({
				kind: "empty",
				icon: "∅",
				title: __("No results"),
				text: notes.length ? frappe.utils.html2text(notes.join("\n")) : __("Nothing matches these filters."),
				actions: this.shell ? [{ label: __("Change the period"), action: () => this.$('[data-filter="__period"],[data-q="__period"]')?.click() }] : undefined,
			});
			this.status.clear();
			this.show_summary("empty");
			return;
		}
		if (!session) return;
		const token = ++this.render_token;
		const charts = this.state.mode === "charts";
		const pivot = this.state.mode === "pivot";
		const pages = this.state.mode === "pages";
		// The pivot and the charts read their own views: what the page shows around them
		// (summary cards, status bar, notices) needs no grid view (ReportSession.summarize).
		const light = charts || pivot;
		// the Statement with columns of its own reads them (statement_state)
		const shown = this.statement_state();
		const spec = session.spec_of(shown);
		const key = session.view_key(spec);
		let opened;
		const kept = this.opened;
		if (kept && kept.key === key && (kept.view || light)) {
			// Same rows and numbers (a change of mode, density, subtotals, or of the columns of
			// a grouped view): the view stays, with what the engine does not compute renewed.
			session.supersede();
			opened = session.adopt(kept, spec);
		} else {
			try {
				opened = light ? await session.summarize(this.state, spec) : await session.open(shown, "grid", spec);
			} catch (e) {
				// The result was replaced (its tables deleted) while this view was being opened.
				if (session !== this.session) return;
				throw e;
			}
		}
		if (!opened) return;
		if (token !== this.render_token || session !== this.session) {
			if (opened !== this.opened) await session.close_view(opened);
			return;
		}
		const previous = this.opened === opened ? null : this.opened;
		this.opened = opened;
		const mode = { tree: "tree", levels: "tree", group: "group", flat: "flat", report: "flat" }[opened.post.shape];
		this.result = { mode };
		this.overlay.hide();
		// What the view state asks for and the screen does not do is said, once, not dropped.
		this.notices.show(describe_notices(opened.post.notices, report.columns));
		this.refresh_controls();
		try {
			if (charts || pivot || pages) {
				this.grid.destroy();
				if (!pivot) await this.close_pivot();
				if (!charts) await this.close_charts();
				if (!pages) this.pages.destroy();
			} else {
				await this.close_charts();
				await this.close_pivot();
				this.pages.destroy();
				await this.grid.show({
					report,
					opened,
					session,
					state: shown,
					config: this.config,
					fmt: this.formatter,
				});
			}
		} finally {
			// The view shown before goes even when the grid failed to draw the new one.
			if (previous) await session.close_view(previous);
		}
		if (this.opened === opened) {
			this.update_status(opened.counts);
			await this.update_summary(opened, session);
		}
		if (charts && this.opened === opened) await this.show_charts(session);
		if (pivot && this.opened === opened) await this.show_pivot(session);
		if (pages && this.opened === opened) {
			await this.pages.show({ report, opened, session, state: this.state, config: this.config, fmt: this.formatter });
		}
		this.update_url(this.last_filters, this.state, default_state(this.config));
	}

	// Status bar (§8أ.5). Rows are the facts of the report (the leaves of a tree), as in the
	// badge of the grand total: those that pass the browser filters, of all of them. Groups
	// and tree parents are counted apart; folding changes neither number.
	update_status(counts) {
		this.shell?.set_counts(counts);
		this.status.update({
			row_count: counts.shown,
			fact_count: counts.total,
			group_count: counts.groups,
			filters: this.controls.active_count(),
			noun: this.config?.rows_label,
		});
	}

	/** Summary cards in a state without numbers (loading, error, no rows). */
	show_summary(status) {
		const pairs = this.config?.summary?.kind === "balance_pairs" ? this.config.summary.pairs || [] : [];
		if (!pairs.length) {
			this.summary.hide();
			return;
		}
		this.summary.show({ status, cards: pairs.map((p) => ({ label: p.label })) });
	}

	/**
	 * Summary cards (register.summary, kind "balance_pairs"): the debit and credit totals of
	 * the grand total shown, read from the engine's view (or the report's own reference row
	 * when that is the grand total shown, ADR-008). The difference is the one subtraction of
	 * the two totals read; "balanced" is that difference rounding to zero at the precision
	 * of the column.
	 */
	async update_summary(opened, session) {
		const pairs = this.config?.summary?.kind === "balance_pairs" ? this.config.summary.pairs || [] : [];
		if (!pairs.length) {
			this.summary.hide();
			return;
		}
		const keys = pairs.flatMap((p) => [p.debit, p.credit]).filter((k) => this.controls.column(k));
		let values;
		try {
			values = await session.summary_totals(opened, keys);
		} catch (e) {
			if (this.opened !== opened) return;
			throw e;
		}
		if (this.opened !== opened) return;
		const counts = opened.counts;
		if (!counts.shown) {
			this.show_summary("empty");
			return;
		}
		const fmt = this.formatter;
		const currencies = opened.totals.currencies || {};
		const cards = pairs.map((p) => {
			const dcol = this.controls.column(p.debit);
			const ccol = this.controls.column(p.credit);
			if (!dcol || !ccol) return { label: p.label, debit_html: "—", credit_html: "—", balanced: false, diff_text: "—" };
			const d = values[p.debit];
			const c = values[p.credit];
			const diff = (d ?? 0) - (c ?? 0);
			const row = (key, v) => ({ __kind: "grand_total", __mixed: {}, ...currencies, [key]: v });
			return {
				label: p.label,
				debit_html: d === null || d === undefined ? "—" : fmt.value_html(dcol, row(p.debit, d)),
				credit_html: c === null || c === undefined ? "—" : fmt.value_html(ccol, row(p.credit, c)),
				balanced: fmt.sign_of(dcol, row(p.debit, diff)) === "zero",
				diff_text: fmt.number_text(dcol, Math.abs(diff)),
			};
		});
		this.summary.show({
			status: "ready",
			cards,
			filtered: opened.post.fact_filter.length > 0,
			shown: counts.shown,
			total: counts.total,
		});
	}

	// A parent of the report tree was opened or closed: the fold is an engine filter.
	toggle_tree(rid) {
		if (!this.report?.tree) return;
		this.state.tree.expanded = toggle_tree_node(this.state, this.report, rid);
		this.render();
	}

	// A group of a grouped view was opened or closed in the view itself: the fold goes into
	// the view state and the URL, nothing is rendered again.
	save_fold(expanded) {
		if (!this.state) return;
		this.state.group.expanded = expanded;
		this.update_url(this.last_filters, this.state, default_state(this.config));
	}

	// A column was resized in the grid (it already shows the new width).
	save_width(key, width) {
		if (!this.state) return;
		this.state.columns.widths[key] = width;
		this.update_url(this.last_filters, this.state, default_state(this.config));
	}

	set_subtotals(on) {
		if (!this.state || this.state.group.subtotals === on) return;
		this.state.group.subtotals = on;
		this.render();
	}

	// "Expand all" / "collapse all" of the toolbar.
	fold_all(open) {
		if (!this.report || !this.state) return;
		if (this.state.mode === "pivot") {
			this.pivot.fold_all(open).catch((e) => this.show_error(e));
			return;
		}
		const change = fold_all(this.state, this.report, open);
		if (!change) return;
		Object.assign(this.state, change);
		this.render();
	}

	show_error(e) {
		const exc = e?.exc_type || null;
		const title = (ERROR_TITLES[exc] || (() => __("Something went wrong")))();
		// What was on screen no longer stands for the criteria: its view and tables go.
		this.close_session().catch(() => {});
		this.status.clear();
		this.show_summary("error");
		this.overlay.show({
			kind: "error",
			icon: "!",
			tone: "err",
			title,
			text: e?.message || "",
			code: exc || "",
			// a bundle of an older build: only a reload brings the new one
			actions: e?.rv_reload
				? [{ label: __("Reload the page"), primary: true, action: () => window.location.reload() }]
				: [{ label: __("Try again"), primary: true, action: () => this.run() }],
		});
	}

	/** The answer of `run` as the server sent it (ADR-006 raw_data), or null before a result. */
	raw_data() {
		return this.raw_cache(this.raw_kept, this.raw_report);
	}
}

// Methods of ReportViewPage kept in host/*.js, one module per concern, installed on its
// prototype (as views/pages_view.js does): one object and one `this` for every caller.
for (const part of [PagesHost, ExportFlow, DebugHooks, RangeHost, SavedViewsHost]) {
	for (const [name, d] of Object.entries(Object.getOwnPropertyDescriptors(part.prototype))) {
		if (name !== "constructor") Object.defineProperty(ReportViewPage.prototype, name, d);
	}
}

frappe.provide("report_view");
// The modules the Charts bundle shares with the page (views/charts_shared.js): one copy of
// each, so that close_popover() closes a popover the charts opened too.
const shared = { popover, set_filter, icons: { icons }, chart_config, dashboard_state, drawer: { Drawer } };
Object.assign(window.report_view, { register, get_config, ReportViewPage, shared });
