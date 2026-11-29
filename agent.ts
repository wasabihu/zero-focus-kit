// Root Agent plugin entrypoint for one-command installation via:
//   agent-autoloop add https://github.com/wasabihu/zero-focus-kit
// Then reference `"use": "zero-focus-kit"` in ~/.agent-autoloop/rules.json.
export { default } from "./plugins/zero-focus-agent/agent.ts";
