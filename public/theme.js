/* Runs before the page is drawn, so that a chosen theme never flashes. Without a choice the computer's setting counts. */
try {
	const saved = localStorage.getItem("lab-theme"); // written by shell.js
	if (saved === "light" || saved === "dark") document.documentElement.dataset.theme = saved;
} catch {
	// storage is blocked: the computer's setting counts
}
