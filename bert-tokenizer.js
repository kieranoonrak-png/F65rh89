// Minimal BERT WordPiece tokenizer (uncased), matching Hugging Face BertNormalizer + BertPreTokenizer + WordPiece.
export class BertTokenizer {
  constructor(vocabText) {
    this.vocab = new Map(); vocabText.split('\n').forEach((t, i) => this.vocab.set(t, i));
    this.cls = this.vocab.get('[CLS]'); this.sep = this.vocab.get('[SEP]'); this.unk = this.vocab.get('[UNK]');
  }
  static isPunct(ch) {
    const c = ch.codePointAt(0);
    if ((c >= 33 && c <= 47) || (c >= 58 && c <= 64) || (c >= 91 && c <= 96) || (c >= 123 && c <= 126)) return true;
    return /\p{P}/u.test(ch);
  }
  static isChinese(c) {
    return (c >= 0x4E00 && c <= 0x9FFF) || (c >= 0x3400 && c <= 0x4DBF) || (c >= 0x20000 && c <= 0x2A6DF) || (c >= 0x2A700 && c <= 0x2B73F) ||
      (c >= 0x2B740 && c <= 0x2B81F) || (c >= 0x2B820 && c <= 0x2CEAF) || (c >= 0xF900 && c <= 0xFAFF) || (c >= 0x2F800 && c <= 0x2FA1F);
  }
  normalize(text) {
    let out = '';
    for (const ch of text) {
      const c = ch.codePointAt(0);
      if (c === 0 || c === 0xFFFD) continue;
      if (ch === '\t' || ch === '\n' || ch === '\r' || /\s/u.test(ch)) { out += ' '; continue; }
      if (/\p{C}/u.test(ch)) continue;
      if (BertTokenizer.isChinese(c)) { out += ' ' + ch + ' '; continue; }
      out += ch;
    }
    return out.toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '');
  }
  words(text) {
    const res = [];
    for (const w of this.normalize(text).split(' ')) {
      if (!w) continue;
      let cur = '';
      for (const ch of w) { if (BertTokenizer.isPunct(ch)) { if (cur) res.push(cur); res.push(ch); cur = ''; } else cur += ch; }
      if (cur) res.push(cur);
    }
    return res;
  }
  wordpiece(w) {
    const chars = [...w];
    if (chars.length > 100) return [this.unk];
    const ids = []; let start = 0;
    while (start < chars.length) {
      let end = chars.length, id = null;
      while (start < end) {
        let sub = chars.slice(start, end).join('');
        if (start > 0) sub = '##' + sub;
        if (this.vocab.has(sub)) { id = this.vocab.get(sub); break; }
        end--;
      }
      if (id === null) return [this.unk];
      ids.push(id); start = end;
    }
    return ids;
  }
  pieces(text, cap = 600) {
    const ids = [];
    for (const w of this.words(text)) { ids.push(...this.wordpiece(w)); if (ids.length > cap) break; }
    return ids;
  }
  // [CLS] a [SEP] b [SEP], longest-first truncation; returns ids and token type ids
  encodePair(a, b, maxLen = 256) {
    let A = this.pieces(a, maxLen), B = this.pieces(b, maxLen);
    while (A.length + B.length > maxLen - 3) { if (A.length > B.length) A.pop(); else B.pop(); }
    const ids = [this.cls, ...A, this.sep, ...B, this.sep];
    const tt = ids.map((_, i) => (i <= A.length + 1 ? 0 : 1));
    return { ids, tt };
  }
  encode(text, maxLen = 512) {
    let ids = [];
    for (const w of this.words(text)) { ids.push(...this.wordpiece(w)); if (ids.length > maxLen - 2) break; }
    ids = ids.slice(0, maxLen - 2);
    return [this.cls, ...ids, this.sep];
  }
}
