'use strict';
// Which connection attempts Cortex refused, so "my AI app cannot connect" can be traced to a time and a reason.
// Every field is one of the fixed words below or a time, count or status. Nothing the caller sent is written: no
// address, query, link, token, header or IP (a wrong link can be a real secret with a typo, or an older one).
// Kept in .cortex (this computer only, never synced): the last 200 entries, the same attempt within 10 minutes counted.
const fs = require('fs');
const path = require('path');

const MAX = 200; const SAME_MS = 10 * 60e3;
const WHY = {
  'wrong-link': 'The connector link was not the current one',
  'no-key': 'The address had no secret part and no key was sent',
  'wrong-key': 'A key was sent, but it was not valid',
  'other-website': 'The request came from another website',
  'wrong-session': 'The MCP session belongs to another connection',
  'sign-in-lookup': 'The app looked for a sign-in (OAuth). Cortex has none: the full connector link is the key',
};
const METHODS = new Set(['GET', 'POST', 'DELETE', 'HEAD', 'OPTIONS']);
const appOf = (ua) => (/anthropic|claude/i.test(ua) ? 'Claude' : /openai|chatgpt/i.test(ua) ? 'ChatGPT' : 'other');

/** Addresses an MCP app asks for when it looks for an OAuth sign-in. Cortex has none, so the answer is always 404,
 *  the same with a right, wrong or missing link. These are not Cortex pages, so nothing else is hidden by this. */
const SIGN_IN = /^(?:\/mcp(?:\/[^/]*)?)?\/\.well-known\/(?:oauth-protected-resource|oauth-authorization-server|openid-configuration)(?:\/|$)|^\/(?:register|authorize|token)\/?$/;
const isSignInLookup = (pathname) => SIGN_IN.test(pathname);

function createConnectorLog(vault) {
  const file = path.join(vault, '.cortex', 'connector-refused.json');
  let list = []; let timer = null;
  try { const old = JSON.parse(fs.readFileSync(file, 'utf8')); if (Array.isArray(old)) list = old.filter((e) => e && WHY[e.why]).slice(-MAX); } catch { /* none yet */ }
  const save = () => {
    timer = null;
    try { fs.writeFileSync(file + '.tmp', JSON.stringify(list, null, 1)); fs.renameSync(file + '.tmp', file); } catch { /* best effort: never block an answer */ }
  };
  return {
    file,
    add(req, why, status, local) {
      try {
        if (!WHY[why]) return;
        const now = Date.now(); const e = { why, means: WHY[why], status: Number(status), method: METHODS.has(req.method) ? req.method : 'other', app: appOf(String(req.headers['user-agent'] || '')), from: local ? 'this computer' : 'outside' };
        const same = list.find((x) => x.why === e.why && x.status === e.status && x.method === e.method && x.app === e.app && x.from === e.from && now - Date.parse(x.first) < SAME_MS);
        if (same) { same.last = new Date(now).toISOString(); same.count += 1; } else { const at = new Date(now).toISOString(); list.push({ first: at, last: at, count: 1, ...e }); if (list.length > MAX) list = list.slice(-MAX); }
        if (!timer) { timer = setTimeout(save, 500); if (timer.unref) timer.unref(); } // at most two writes a second, however many attempts
      } catch { /* a log must never change an answer */ }
    },
  };
}

module.exports = { createConnectorLog, isSignInLookup, WHY, MAX };
