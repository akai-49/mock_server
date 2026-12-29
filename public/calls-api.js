/**
 * Ask the lab's server, which has the API key. For the Calls page and its phone window.
 *
 * @param {string} path Route under /api/calls/, with its query.
 * @param {object} [fields] JSON body. With it, the request is a POST.
 * @returns {Promise<{status: number, body: object}>} The answer; code LAB_STOPPED when there is none.
 */
export async function ask(path, fields) {
	try {
		const response = await fetch(`/api/calls/${path}`, fields && {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(fields),
		});
		return { status: response.status, body: await response.json() };
	} catch {
		return { status: 0, body: { code: "LAB_STOPPED", detail: "The lab isn't answering. Is it still running?" } };
	}
}
