// Constants used by both the Worker and the browser. Plain values only: the browser
// build must not pull in any server code.

// The one reply for a refused or failed model call (our daily cap, a gateway 429/403,
// any model error). The panel shows it as a notice; DNS checks keep working.
export const LIMIT_MESSAGE =
	"Demo limit reached for now. DNS checks still work in the panel; try the chat again later.";

// The reply for a model error that isn't a usage limit (a 400, a 5xx, a 403 policy
// refusal, the network, or our counter being unreachable). It doesn't say what went
// wrong; the Worker log has the details.
export const MODEL_ERROR_MESSAGE =
	"The assistant couldn't answer just now. DNS checks still work in the panel; please try again in a moment.";

// Longest chat message the agent accepts. The browser stops typing at this length;
// the agent checks again, since a page can be changed.
export const MAX_MESSAGE_CHARS = 2000;
