/**
 * The notes box of the Calls page: notes on the calls of this browser tab, with tags, a reminder and files.
 *
 * What a person typed stays in this tab until it is saved, also after a refresh. A chosen file does not: the browser
 * forgets it.
 */
import { ask } from "./calls-api.js";

const $ = (id) => document.getElementById(id);
const SAVED_KEY = "lab-notes";
const CALLS_KEPT = 10;
const DUE_EVERY_MS = 60_000;
const MAX_FILE_BYTES = 3 * 1024 * 1024; // the same as in calling_check/server.js
const FIELDS = { title: "note-title", text: "note-text", tags: "note-tags", remind_at: "note-remind" };
/** The other names that the API gives to the field of the file. */
const FILE_FIELDS = ["file", "file_name", "content"];

/**
 * `calls`: `{id, label}`, newest first. `open`: the chosen call. `drafts`: what is typed and not saved, by call. Read at
 * once: after a refresh, the phone window can report its call before the page is ready.
 */
const state = JSON.parse(sessionStorage.getItem(SAVED_KEY)) ?? { calls: [], open: "", drafts: {} };
/** The notes of the chosen call, as the API gave them. */
let notes = [];

/** An element with a text. */
const make = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });

/** Say something about the notes. `isBad` marks an error. */
function say(text, isBad = false) {
	$("notes-news").textContent = text;
	$("notes-news").dataset.type = isBad ? "error" : "";
}

/** The typed fields as they are on the page. */
const typed = () => Object.fromEntries(Object.entries(FIELDS).map(([name, id]) => [name, $(id).value]));

/** Whether something is typed or chosen that would be lost. */
const hasDraft = () => Boolean(state.drafts[state.open] || $("note-file").files.length);

/** Keep the state for a refresh of the page. */
const keep = () => sessionStorage.setItem(SAVED_KEY, JSON.stringify(state));

/** A time of the API as the text of a time field, in this computer's time. */
function toLocal(iso) {
	if (!iso) return "";
	const time = new Date(iso);
	return new Date(time - time.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

/** Keep what is typed. The note gets its own ID at the first letter, so a repeated save makes no second note. */
function keepDraft() {
	const fields = typed();
	const old = state.drafts[state.open];
	if (Object.values(fields).some(Boolean) || old?.is_saved) {
		state.drafts[state.open] = { note_ref: crypto.randomUUID(), ...old, ...fields };
	} else delete state.drafts[state.open];
	keep();
}

/** Put the draft of the chosen call in the form, or empty the form. */
function showDraft() {
	const draft = state.drafts[state.open] ?? {};
	for (const [name, id] of Object.entries(FIELDS)) $(id).value = draft[name] ?? "";
	$("note-file").value = "";
	$("note-form-title").textContent = draft.is_saved ? "Change the note" : "New note";
	markField(null);
}

/** Mark the wrong field, by its name in the API, and go to it. Without a name, none is wrong. */
function markField(name) {
	const wrong = FILE_FIELDS.includes(name) ? "note-file" : FIELDS[name];
	for (const id of [...Object.values(FIELDS), "note-file"]) $(id).setAttribute("aria-invalid", String(id === wrong));
	if (wrong) $(wrong).focus();
}

/** Show the chosen call: its draft and its notes. */
function openCall(id) {
	state.open = id;
	keep();
	$("notes").hidden = !id;
	$("note-call").replaceChildren(...state.calls.map((call) => new Option(call.label, call.id, false, call.id === id)));
	notes = [];
	$("note-list").replaceChildren();
	$("no-notes").hidden = true;
	say("");
	showDraft();
	return readNotes();
}

/**
 * Put a call in the list of the box. The box changes to it, unless something is typed that is not saved.
 *
 * @param {string} id Call ID of the API.
 * @param {string} label What a person calls it.
 */
export function addCall(id, label) {
	if (!id || state.calls.some((call) => call.id === id)) return;
	state.calls = [{ id, label }, ...state.calls.filter((call, i) => i < CALLS_KEPT - 1 || call.id === state.open || state.drafts[call.id])];
	openIfFree(id);
}

/** Change to a call, or only offer it in the list while something is typed. */
function openIfFree(id) {
	if (!state.open || !hasDraft()) return openCall(id);
	keep();
	$("note-call").replaceChildren(...state.calls.map((call) => new Option(call.label, call.id, false, call.id === state.open)));
	say("There is a newer call. Choose it in the list above when this note is saved.");
}

/** Read the notes of the chosen call and show them. */
async function readNotes() {
	const call = state.open;
	if (!call) return;
	const { status, body } = await ask(`notes?${new URLSearchParams({ call })}`);
	if (call !== state.open) return; // another call was chosen meanwhile
	if (status !== 200) return say(body.detail ?? `Status ${status}`, true);
	notes = body.notes;
	$("note-list").replaceChildren(...notes.map(showNote));
	$("no-notes").hidden = notes.length > 0;
}

/** A button of a note. The note's name is in its label, because each note has the same buttons. */
function button(text, about, onClick) {
	const made = Object.assign(make("button", text), { type: "button" });
	made.setAttribute("aria-label", `${text}: ${about}`);
	made.addEventListener("click", onClick);
	return made;
}

/** One note of the list. */
function showNote(note) {
	const name = note.title || "Note";
	const item = make("li", "");
	item.className = "reply";
	const head = make("div", "");
	head.className = "reply-head";
	head.append(make("strong", name), make("span", new Date(note.updated_at).toLocaleString()));
	const text = make("p", note.text);
	text.className = "note-text";
	item.append(head, text);
	if (note.tags.length) {
		const tags = make("div", "");
		tags.className = "chips";
		tags.append(...note.tags.map((tag) => Object.assign(make("span", tag), { className: "tag" })));
		item.append(tags);
	}
	if (note.remind_at) item.append(make("p", `Reminder: ${new Date(note.remind_at).toLocaleString()}`));
	for (const file of note.files) {
		const row = make("div", "");
		row.className = "actions";
		row.append(button(file.file_name, "download", () => getFile(note, file)), button("Remove", file.file_name, () => removeFile(note, file)));
		item.append(row);
	}
	const actions = make("div", "");
	actions.className = "actions";
	actions.append(button("Edit", name, () => editNote(note)), button("Delete", name, () => deleteNote(note, name)));
	item.append(actions);
	return item;
}

/** Put a saved note in the form. Asks first when something else is typed there. */
function editNote(note) {
	const isOther = state.drafts[state.open]?.note_ref !== note.note_ref;
	if (isOther && hasDraft() && !confirm("Drop what you typed? It isn't saved.")) return;
	state.drafts[state.open] = {
		note_ref: note.note_ref, is_saved: true, title: note.title, text: note.text, tags: note.tags.join(", "), remind_at: toLocal(note.remind_at),
		remind_was: toLocal(note.remind_at),
	};
	keep();
	showDraft();
	say("");
	$("note-text").focus();
}

/** Empty the form. */
function clearForm() {
	delete state.drafts[state.open];
	keep();
	showDraft();
	say("");
	$("note-text").focus();
}

/** The file as base64. */
function readFile(file) {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(",") + 1));
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(file);
	});
}

/** Put the chosen file on a saved note. Returns what went wrong, or an empty text. */
async function sendFile(call, note_ref, file) {
	const content = await readFile(file).catch(() => null);
	if (content === null) return "The browser can't read this file.";
	const { status, body } = await ask("note-file", { call, note_ref, file_name: file.name, content });
	return status === 200 ? "" : (body.detail ?? `Status ${status}`);
}

/** Save the note, then its file. What is typed goes away only after both are saved. */
async function saveNote() {
	const save = $("save-note");
	if (save.hasAttribute("aria-busy")) return;
	const call = state.open;
	const [file] = $("note-file").files;
	markField(null);
	if (!$("note-text").value.trim()) {
		markField("text");
		return say("Type the note.", true);
	}
	if (file?.size > MAX_FILE_BYTES) {
		markField("file");
		return say("This page takes files up to 3 MB.", true);
	}
	keepDraft();
	const draft = state.drafts[call];
	const sent = JSON.stringify(typed());
	save.setAttribute("aria-busy", "true");
	say("Saving…");
	const { status, body } = await ask("note", {
		call,
		note_ref: draft.note_ref,
		text: draft.text,
		title: draft.title,
		tags: draft.tags.split(",").map((tag) => tag.trim()).filter(Boolean),
		// not sent again unchanged: the field has no seconds, so the same reminder would count as a new one
		remind_at: draft.remind_at === draft.remind_was ? undefined : draft.remind_at && new Date(draft.remind_at).toISOString(),
	});
	const isSaved = status === 200;
	if (isSaved && state.drafts[call]) state.drafts[call].is_saved = true;
	const fileProblem = isSaved && file ? await sendFile(call, draft.note_ref, file) : "";
	save.removeAttribute("aria-busy");
	keep();
	if (call !== state.open) {
		const problem = isSaved ? fileProblem : (body.detail ?? `Status ${status}`);
		if (isSaved) dropDraft(call, draft.note_ref);
		return say(problem ? `The note on the call before: ${problem}` : "The note on the call before is saved.", Boolean(problem));
	}
	if (!isSaved) {
		markField(body.field);
		return say(body.detail ?? `Status ${status}`, true);
	}
	readDue();
	await readNotes();
	if (fileProblem) {
		$("note-form-title").textContent = "Change the note";
		markField("file");
		return say(`The note is saved, but its file is not: ${fileProblem}`, true);
	}
	if (JSON.stringify(typed()) !== sent) {
		$("note-file").value = "";
		return say("Saved. What you typed after that is not saved yet.");
	}
	dropDraft(call, draft.note_ref);
	if (call === state.open) showDraft();
	say("The note is saved.");
}

/** Forget the draft of a saved note. */
function dropDraft(call, note_ref) {
	if (state.drafts[call]?.note_ref === note_ref) delete state.drafts[call];
	keep();
}

/** Delete a note after a question. */
async function deleteNote(note, name) {
	if (!confirm(`Delete "${name}"? Its files go too.`)) return;
	const { status, body } = await ask("note-delete", { call: note.call, note_ref: note.note_ref });
	if (status !== 200) return say(body.detail ?? `Status ${status}`, true);
	dropDraft(note.call, note.note_ref);
	if (note.call !== state.open) return;
	if (!state.drafts[note.call]) showDraft();
	readDue();
	await readNotes();
	say("The note is deleted.");
	$("notes-title").focus();
}

/** Save a file of a note on this computer. */
async function getFile(note, file) {
	const { status, body } = await ask(`note-file?${new URLSearchParams({ call: note.call, note_ref: note.note_ref, file: file.file })}`);
	if (status !== 200) return say(body.detail ?? `Status ${status}`, true);
	const bytes = Uint8Array.from(atob(body.content), (letter) => letter.charCodeAt(0));
	const href = URL.createObjectURL(new Blob([bytes]));
	Object.assign(document.createElement("a"), { href, download: body.file_name }).click();
	setTimeout(() => URL.revokeObjectURL(href), DUE_EVERY_MS); // the browser reads it after the click
}

/** Take a file off a note after a question. */
async function removeFile(note, file) {
	if (!confirm(`Remove "${file.file_name}"?`)) return;
	const { status, body } = await ask("note-file-delete", { call: note.call, note_ref: note.note_ref, file: file.file });
	if (status !== 200) return say(body.detail ?? `Status ${status}`, true);
	await readNotes();
	say("The file is removed.");
	$("notes-title").focus();
}

/** Show the reminders whose time has come. A site without notes has none, and the box itself says what is wrong. */
async function readDue() {
	const { status, body } = await ask("due-notes");
	if (status !== 200) return;
	$("due").hidden = !body.notes.length;
	const isSame = $("due-list").dataset.shown === JSON.stringify(body.notes);
	if (isSame) return; // a new list would take the focus away
	$("due-list").dataset.shown = JSON.stringify(body.notes);
	$("due-list").replaceChildren(...body.notes.map((note) => {
		const name = note.title || "Note";
		const item = make("li", "");
		item.className = "reply";
		const text = make("p", note.text);
		text.className = "note-text";
		const actions = make("div", "");
		actions.className = "actions";
		actions.append(button("Open", name, () => openDue(note)), button("Done", name, () => endReminder(note)));
		item.append(make("strong", `${name}, ${note.external_ref || "no record"}`), text, actions);
		return item;
	}));
}

/** Show the call of a due note. */
function openDue(note) {
	if (note.call !== state.open) {
		if ($("note-file").files.length && !confirm("Drop the chosen file? It isn't saved.")) return;
		if (!state.calls.some((call) => call.id === note.call)) state.calls.push({ id: note.call, label: note.external_ref || note.call });
		openCall(note.call);
	}
	$("notes-title").focus();
}

/** Take the reminder off a note. The note stays. */
async function endReminder(note) {
	const { status, body } = await ask("note", { call: note.call, note_ref: note.note_ref, text: note.text, remind_at: "" });
	$("notes").hidden = false;
	if (status !== 200) return say(body.detail ?? `Status ${status}`, true);
	const draft = state.drafts[note.call];
	if (draft?.note_ref === note.note_ref) { // else its next save sets the reminder again
		draft.remind_at = draft.remind_was = "";
		keep();
		if (note.call === state.open) $("note-remind").value = "";
	}
	await Promise.all([readDue(), note.call === state.open && readNotes()]);
	$("notes-title").focus();
}

/** Show the calls and the typed text of this tab, and look for reminders from now on. Call it once. */
export function startNotes() {
	if (state.open) openCall(state.open);
	for (const id of Object.values(FIELDS)) $(id).addEventListener("input", keepDraft);
	$("note-call").addEventListener("change", ({ target }) => openCall(target.value));
	$("note-form").addEventListener("submit", (event) => {
		event.preventDefault();
		saveNote();
	});
	$("clear-note").addEventListener("click", clearForm);
	readDue();
	setInterval(readDue, DUE_EVERY_MS);
}
