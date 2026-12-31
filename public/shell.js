/**
 * The frame around every page: the left sidebar with the theme switch, the phone menu, and the strip in index.html that
 * says whether the page sends something out. Every document uses it: index.html (all the tools), otp.html (OTP codes) and calls.html (Calls).
 */

/** Below this width the sidebar is a menu. Keep it the same as in styles.css. */
const MENU_QUERY = "(max-width: 800px)";
const LAB_NAME = "MSuite Test Lab";
const THEME_KEY = "lab-theme"; // read by theme.js before the page is drawn
const THEMES = {
	light: ["Light", '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.4 1.4M17.6 17.6 19 19M5 19l1.4-1.4M17.6 6.4 19 5"/>'],
	dark: ["Dark", '<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5z"/>'],
};

const PIXEL_OUT = "Events go to Meta through the pixel you set up.";

/**
 * Every tool, in sidebar order. `panel` is the element in index.html that shows it; a page without one has its own
 * document (`href`). `sends` is what the strip says: `[goes out, first words, rest]`, or "pixel" when it depends on
 * whether a pixel runs. `log` pages show the list of events beside them. `icon` is SVG content.
 */
export const PAGES = [
	{ id: "setup", group: "Meta", label: "Pixel setup", panel: "setup-tab", sends: "pixel", icon: '<path d="M8 8 4 12l4 4M16 8l4 4-4 4"/>' },
	{ id: "events", group: "Meta", label: "Events", panel: "events-tab", sends: "pixel", log: true, icon: '<path d="M13 3 5 14h6l-1 7 8-11h-6z"/>' },
	{ id: "form", group: "Meta", label: "Lead form", panel: "form-tab", sends: "pixel", log: true, icon: '<path d="M5 4h14v16H5zM8 9h8M8 13h8M8 17h4"/>' },
	{ id: "funnel", group: "Meta", label: "Shop funnel", panel: "funnel-tab", sends: "pixel", log: true, icon: '<path d="M4 5h16l-6 8v6l-4-2v-4z"/>' },
	{ id: "how", group: "Meta", label: "How it works", panel: "arch-tab", sends: [false, "Sends nothing.", "This page only explains."], icon: '<path d="M4 5h6v5H4zM14 14h6v5h-6zM10 7.5h7V14"/>' },
	{ id: "audiences", group: "Meta", label: "Audience scenarios", panel: "audience-scenarios-tab", sends: [true, "Sends for real.", "These events go into the dataset's history. Preview sends nothing."], icon: '<circle cx="9" cy="9" r="3.2"/><path d="M3 19c.6-3.4 3-5 6-5s5.4 1.6 6 5M16 6.2a3 3 0 0 1 0 5.6M17.5 14.3c2 .6 3.2 2.2 3.5 4.7"/>' },
	{ id: "receive", group: "Webhooks", label: "Receive", panel: "webhook-receiver-tab", sends: [false, "Sends nothing.", "This page only receives. Anyone who has the URL can send to it."], icon: '<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M4 20h16"/>' },
	{ id: "send", group: "Webhooks", label: "Send", panel: "inbound-sender-tab", sends: [true, "Sends for real.", "Requests go to the URL you enter."], icon: '<path d="M20 4 3 11l7 3 3 7z"/>' },
	{ id: "mentions", group: "Webhooks", label: "Mentions", panel: "mentions-tab", sends: [false, "Sends nothing.", "This page reads the requests that Receive captured."], icon: '<path d="M4 5h16v11H9l-5 4z"/>' },
	{ id: "calls", group: "Calling", label: "Calls", href: "/calls.html", icon: '<path d="M6 3h4l2 5-2.5 1.5a11 11 0 0 0 5 5L16 12l5 2v4a3 3 0 0 1-3 3A15 15 0 0 1 3 6a3 3 0 0 1 3-3z"/>' },
	{ id: "widget", group: "Calling", label: "Website widget", href: "/widget.html", icon: '<rect x="3" y="4" width="18" height="14" rx="2"/><path d="M3 9h18M15 14h2"/>' },
	{ id: "otp", group: "Sign-in", label: "OTP codes", href: "/otp.html", icon: '<path d="M7 3h10v18H7zM10.5 17.5h3"/>' },
];

/**
 * The page an address opens.
 *
 * @param {string} [hash] `location.hash`.
 * @returns {object} Its entry in PAGES; Pixel setup for an unknown address.
 */
export function pageFromHash(hash = "") {
	return PAGES.find((page) => page.panel && `#${page.id}` === hash) || PAGES[0];
}

/**
 * Fill the strip at the top of the page.
 *
 * @param {boolean} goesOut Whether the page sends something out. Shown in amber.
 * @param {string} lead First words, in bold.
 * @param {string} text The rest.
 * @param {{ href: string, text: string }} [link] A link after the text.
 */
export function setStrip(goesOut, lead, text, link) {
	const strip = document.getElementById("strip");
	const strong = document.createElement("strong");
	strong.textContent = lead;
	strip.classList.toggle("goes-out", goesOut);
	strip.replaceChildren(strong, ` ${text}`);
	if (link) {
		const a = document.createElement("a");
		a.href = link.href;
		a.textContent = link.text;
		strip.append(" ", a);
	}
}

/**
 * Show how many requests the webhook bucket holds, beside Receive. Nothing is shown for zero.
 *
 * @param {number} count Number of requests.
 */
export function setRequestCount(count) {
	const badge = document.querySelector('[data-count="receive"]');
	if (!badge) return;
	badge.textContent = count ? String(count) : "";
	badge.setAttribute("aria-label", count ? `${count} requests` : "");
}

/**
 * Build the sidebar links.
 *
 * @param {boolean} inLab Whether this document is index.html, where most pages are only another `#address`.
 * @returns {string} HTML. All of it comes from PAGES.
 */
function sidebarLinks(inLab) {
	let html = "";
	let group = "";
	for (const page of PAGES) {
		if (page.group !== group) {
			html += `${group ? "</ul>" : ""}<h2 class="nav-group" id="nav-${page.group}">${page.group}</h2><ul aria-labelledby="nav-${page.group}">`;
			group = page.group;
		}
		const href = page.href || `${inLab ? "" : "/"}#${page.id}`;
		html += `<li><a href="${href}" data-page="${page.id}"><svg viewBox="0 0 24 24" aria-hidden="true">${page.icon}</svg><span>${page.label}</span><span class="nav-count" data-count="${page.id}"></span></a></li>`;
	}
	return `${html}</ul>`;
}

/** Add the Light and Dark buttons under the links. Until one is pressed, the computer's setting counts. */
function addThemeSwitch() {
	const root = document.documentElement;
	const system = window.matchMedia("(prefers-color-scheme: dark)");
	const box = document.createElement("div");
	box.className = "theme";
	box.setAttribute("role", "group");
	box.setAttribute("aria-label", "Theme");
	box.innerHTML = Object.entries(THEMES)
		.map(([theme, [label, icon]]) => `<button type="button" data-choice="${theme}"><svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg>${label}</button>`)
		.join("");

	/** Mark the theme that shows now. */
	const mark = () => {
		const shown = root.dataset.theme || (system.matches ? "dark" : "light");
		for (const button of box.children) button.setAttribute("aria-pressed", String(button.dataset.choice === shown));
	};
	box.addEventListener("click", (event) => {
		const theme = event.target.closest("button")?.dataset.choice;
		if (!theme) return;
		root.dataset.theme = theme;
		try {
			localStorage.setItem(THEME_KEY, theme);
		} catch {
			// storage is blocked: the choice lasts until the page closes
		}
		mark();
	});
	system.addEventListener("change", mark);
	mark();
	document.getElementById("sidebar").append(box);
}

/** Make the sidebar work as a menu on a phone: open, close, Escape, backdrop, and keyboard focus. */
function wireMenu() {
	const button = document.getElementById("menu-button");
	const sidebar = document.getElementById("sidebar");
	const content = document.getElementById("content");
	const small = window.matchMedia(MENU_QUERY);

	/** Open or close the menu. While it is open, the page behind it can't be reached. */
	const setOpen = (open) => {
		document.body.classList.toggle("menu-open", open);
		button.setAttribute("aria-expanded", String(open));
		content.inert = open;
		if (open) (sidebar.querySelector("[aria-current]") || sidebar.querySelector("a")).focus();
	};
	const isOpen = () => document.body.classList.contains("menu-open");
	/** Close it and go back to the button that opened it. */
	const dismiss = () => {
		if (!isOpen()) return;
		setOpen(false);
		button.focus();
	};

	button.addEventListener("click", () => setOpen(true));
	document.getElementById("backdrop").addEventListener("click", dismiss);
	document.addEventListener("keydown", (event) => event.key === "Escape" && dismiss());
	sidebar.addEventListener("click", (event) => event.target.closest("a") && dismiss());
	small.addEventListener("change", () => isOpen() && setOpen(false));
}

/**
 * Mark one page as the open one: sidebar, phone title and browser title.
 *
 * @param {object} page Entry in PAGES.
 */
function markPage(page) {
	for (const link of document.querySelectorAll("#sidebar a")) {
		if (link.dataset.page === page.id) link.setAttribute("aria-current", "page");
		else link.removeAttribute("aria-current");
	}
	document.getElementById("page-name").textContent = page.label;
	document.title = `${page.label} | ${LAB_NAME}`;
}

/**
 * Draw the frame of a document that shows one page only.
 *
 * @param {string} pageId ID in PAGES.
 */
export function initShell(pageId) {
	document.getElementById("nav").innerHTML = sidebarLinks(!PAGES.find((p) => p.id === pageId)?.href);
	document.querySelector(".skip").addEventListener("click", (event) => {
		event.preventDefault(); // the address must stay the page's own
		document.getElementById("main-content").focus();
	});
	addThemeSwitch();
	wireMenu();
	markPage(PAGES.find((page) => page.id === pageId));
}

/**
 * Draw the frame of index.html and open the page in the address, now and each time it changes.
 *
 * @param {(page: object) => void} onOpen Called with the entry in PAGES after its panel is shown.
 */
export function initPages(onOpen) {
	initShell(PAGES[0].id);

	/** Show the panel for the address. `moveFocus` puts the keyboard and screen reader at its heading. */
	const open = (moveFocus) => {
		const page = pageFromHash(window.location.hash);
		for (const panel of document.querySelectorAll(".tab-panel")) panel.hidden = panel.id !== page.panel;
		document.getElementById("event-column").hidden = !page.log;
		document.getElementById("workspace").classList.toggle("has-log", Boolean(page.log));
		const feedback = document.getElementById("script-feedback");
		feedback.textContent = "";
		feedback.hidden = page.sends !== "pixel";
		markPage(page);
		if (page.sends !== "pixel") setStrip(...page.sends);
		onOpen(page);
		if (moveFocus) {
			window.scrollTo(0, 0);
			document.querySelector(`#${page.panel} h1`).focus({ preventScroll: true });
		}
	};
	window.addEventListener("hashchange", () => open(true));
	open(false);
}

/**
 * Fill the strip, if the open page is one that sends through the Meta Pixel.
 *
 * @param {boolean} isRunning Whether a pixel runs in this document.
 */
export function updatePixelStrip(isRunning) {
	const page = pageFromHash(window.location.hash);
	if (page.sends !== "pixel") return;
	if (isRunning) setStrip(true, "Sends for real.", PIXEL_OUT);
	else setStrip(false, "Sends nothing.", "No pixel is running.", page.id === "setup" ? undefined : { href: "#setup", text: "Set up a pixel" });
}
