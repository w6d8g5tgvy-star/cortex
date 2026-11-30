'use strict';
// Labeled questions shared by recall-eval.js and mcp-recall-eval.js.
// [project, prompt, expected note ids (any of them counts)]
const POS = [
  ['cortex', 'connect cortex to my phone', ['notes/cortex-phone-link']],
  ['cortex', 'how does the updater confirm or roll back a new version', ['notes/cortex/decisions-and-constraints', 'notes/cortex/architecture']],
  ['roblox-games', 'what are the rules for meshes and UI sizing in my Roblox games', ['notes/roblox-games/roblox-games-hard-rules-and-gotchas', 'notes/roblox-games/design-rules-roblox-ui-feedback-tutorials-models']],
  ['skyblock-macros', 'which features are in scope for the macros project', ['notes/skyblock-macros/skyblock-macros-scope-rules-and-gotchas']],
  ['cortex', 'how do I run the tests', ['notes/cortex/how-to-run-and-test']],
  ['roblox-games', 'what do I need to publish a game for all ages', ['notes/roblox-games/checklist-requirements-to-make-and-publish-roblox-games']],
  ['skyblock-macros', 'what changed in the 26.2 api for the mod', ['notes/skyblock-macros/skyblock-macros-scope-rules-and-gotchas']],
  ['cortex', 'smart app control blocked the setup scripts', ['notes/cortex/setup-and-connection-guide-windows']],
  ['cortex', 'which cortex features spend tokens', ['notes/cortex/token-cost-audit-which-cortex-features-use-ai']],
  ['cortex', 'can cortex overwrite my existing skills', ['notes/cortex/decisions-and-constraints', 'notes/cortex/user-preferences-and-working-style']],
  ['roblox-games', 'how does the sigma tycoon economy work', ['notes/roblox-games/game-sigma-tycoon']],
  ['skyblock-macros', 'where are the gemstone routes', ['notes/skyblock-macros/research-gemstone-routes', 'notes/skyblock-macros/research-gemstone-foraging-and-farming-reference']],
];
module.exports = { POS };
