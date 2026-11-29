// Root Source plugin entrypoint for one-command installation via:
//   agent-autoloop add https://github.com/wasabihu/zero-focus-kit
// Then reference `"adapter": "zero-focus-kit"` in ~/.agent-autoloop/rules.json.
export { default } from "./plugins/zero-focus-source/source.ts";
