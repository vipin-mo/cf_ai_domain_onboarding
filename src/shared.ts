// Constants used by both the Worker and the browser. Plain values only: the browser
// build must not pull in any server code.

// The one reply for a refused or failed model call (our daily cap, a gateway 429/403,
// any model error). The panel shows it as a notice; DNS checks keep working.
export const LIMIT_MESSAGE =
	"Demo limit reached for now. DNS checks still work in the panel; try the chat again later.";

// Longest chat message the agent accepts. The browser stops typing at this length;
// the agent checks again, since a page can be changed.
export const MAX_MESSAGE_CHARS = 2000;
