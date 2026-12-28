/**
 * The interactive terminal UI, built as its own file so that bin.js can start
 * other commands, such as `serve`, without React, Ink and the terminal widgets.
 */
export { renderTerminalUi } from "./tui/index.js";
export { prepareTerminalUi } from "./tui/prepare.js";
