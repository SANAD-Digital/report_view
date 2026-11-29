// Frappe 16's side panel (frappe/public/js/frappe/ui/side_panel.js: a link opened beside the
// page, `body.side-panel-open`) stands over the page, fixed at its inline end. Over a report it
// hid the columns (the owner, 2026-11-30): while it is open the report keeps its width free
// (--rv-side-w, rv_layouts.css .rv-beside-panel), and follows it when it is dragged wider or
// narrower. On a narrow screen the panel takes the whole width: the report stays as it is.

import { frame_resize_observer } from "../util.js";

export class SidePanelRoom {
	/**
	 * @param {HTMLElement} root the page's .rv element
	 * @param {Function} on_change called once the room changed and settled (the columns fit
	 *   the width the report has: it draws again)
	 */
	constructor(root, on_change = () => {}) {
		this.root = root;
		this.on_change = on_change;
		this.room = 0;
		this.panel = null;
		this.sizes = frame_resize_observer(() => this.fit());
		// the panel slides in and out (its inline offset, 200ms): measured again at the end
		this.on_slid = (e) => {
			if (e.target === this.panel) this.fit();
		};
		document.addEventListener("transitionend", this.on_slid, true);
		this.watch = new MutationObserver(() => {
			this.fit();
			clearTimeout(this.again);
			this.again = setTimeout(() => this.fit(), 320);
		});
		this.watch.observe(document.body, { attributes: true, attributeFilter: ["class"] });
		this.fit();
	}

	fit() {
		const open = document.body.classList.contains("side-panel-open");
		const panel = open ? document.querySelector(".side-panel.is-open") : null;
		if (panel !== this.panel) {
			if (this.panel) this.sizes.unobserve(this.panel);
			if (panel) this.sizes.observe(panel);
			this.panel = panel;
		}
		// what the panel covers of the report: its inline end, whatever the direction (the
		// RTL build places the panel on the left); the padding does not move the report's box
		let covered = 0;
		if (panel && this.root.isConnected) {
			const p = panel.getBoundingClientRect();
			const r = this.root.getBoundingClientRect();
			covered = Math.max(0, p.left > r.left + r.width / 2 ? r.right - p.left : p.right - r.left);
		}
		// a panel as wide as the screen (a phone) leaves no room to keep
		const beside = covered > 0 && panel.offsetWidth < window.innerWidth * 0.8;
		this.root.classList.toggle("rv-beside-panel", beside);
		const room = beside ? Math.ceil(covered) : 0;
		if (beside) this.root.style.setProperty("--rv-side-w", `${room}px`);
		else this.root.style.removeProperty("--rv-side-w");
		if (Math.abs(room - this.room) < 8) return;
		this.room = room;
		// after the panel's slide and the report's padding (200ms), or the end of a drag
		clearTimeout(this.settle);
		this.settle = setTimeout(() => this.on_change(), 260);
	}

	destroy() {
		clearTimeout(this.settle);
		clearTimeout(this.again);
		document.removeEventListener("transitionend", this.on_slid, true);
		this.watch.disconnect();
		this.sizes.disconnect();
	}
}
