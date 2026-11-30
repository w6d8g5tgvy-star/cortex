'use strict';
const MAP = { 'ß': 'ss', 'æ': 'ae', 'Æ': 'ae', 'ø': 'o', 'Ø': 'o', 'œ': 'oe', 'Œ': 'oe' };
function slugify(text, { maxLength = 60 } = {}) {
  let s = String(text || '').replace(/[ßæÆøØœŒ]/g, (c) => MAP[c]).normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
  s = s.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return s.slice(0, maxLength).replace(/-+$/, '');
}
module.exports = slugify; module.exports.slugify = slugify;
