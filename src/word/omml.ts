import JSZip from 'jszip';

export const MATHML_NS = 'http://www.w3.org/1998/Math/MathML';
const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const TOKEN_RE = /\[\[PDFREADER_OMML_\d+\]\]/g;

export interface OmmlFormulaEntry {
  token: string;
  display: 'block' | 'inline';
  mathml: string;
  plainText: string;
}

const ALLOWED_TAGS = new Set('math mrow mi mn mo mtext mspace mfrac msqrt mroot msub msup mmsubsup msubsup munder mover munderover mmultiscripts mprescripts none mtable mtr mtd mstyle mphantom menclose'.split(' '));
const ALLOWED_ATTRS = new Set('display mathvariant linethickness accent accentunder stretchy symmetric fence separator lspace rspace notation columnalign'.split(' '));
const OPERATORS = new Set('+-=<>/ *!,;:|()[]{}±∓×÷·⋅∘≤≥≠≈≡∼≃≅∝∞∈∉⊂⊃⊆⊇∪∩∅∀∃¬∧∨⇒⇔→←↔∂∇∑∏∫∬∭∮′″−⟨⟩‖⊥∥'.replace(' ', ''));
const STYLE_MAP: Record<string, string> = { p: 'normal', b: 'bold', bi: 'bold-italic', i: 'italic' };
const PASS_THROUGH = new Set(['oMath', 'e', 'num', 'den', 'sub', 'sup', 'deg', 'lim', 'fName', 'box']);

const localName = (node: Node | null | undefined) =>
  node?.nodeType === 1 ? ((node as Element).localName || (node as Element).nodeName.replace(/^[^:]+:/, '')) : '';
const childEls = (el: Element) => Array.from(el.children);
const findChild = (el: Element, name: string) => childEls(el).find(c => localName(c) === name);
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function attrVal(el: Element | undefined, propName: string): string | undefined {
  const prop = el && findChild(el, propName);
  if (!prop) return undefined;
  for (const attr of Array.from(prop.attributes)) {
    if (attr.localName === 'val' || attr.name === 'val' || attr.name.endsWith(':val')) return attr.value;
  }
  return '';
}

function tag(name: string, content: string, attrs?: Record<string, string | undefined>): string {
  const a = attrs ? Object.entries(attrs).filter(([, v]) => v).map(([k, v]) => ` ${k}="${esc(v!)}"`).join('') : '';
  return content ? `<${name}${a}>${content}</${name}>` : `<${name}${a}/>`;
}

function tokenizeRun(text: string, variant?: string, plain?: boolean): string {
  if (!text) return '';
  if (plain) return tag('mtext', esc(text));
  const tokens: string[] = [];
  for (let i = 0; i < text.length; ) {
    const ch = text[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[0-9.]/.test(text[j])) j++;
      tokens.push(tag('mn', esc(text.slice(i, j)), { mathvariant: variant }));
      i = j;
    } else if (OPERATORS.has(ch)) {
      tokens.push(tag('mo', esc(ch))); i++;
    } else {
      tokens.push(tag('mi', esc(ch), { mathvariant: variant })); i++;
    }
  }
  return !tokens.length ? tag('mspace', '') : tokens.length === 1 ? tokens[0] : tag('mrow', tokens.join(''));
}

function convertChildren(parent: Element | undefined): string {
  if (!parent) return tag('mrow', '');
  const parts = childEls(parent).map(convertNode).filter(Boolean);
  return !parts.length ? tag('mrow', '') : parts.length === 1 ? parts[0] : tag('mrow', parts.join(''));
}

const child = (el: Element, name: string) => convertChildren(findChild(el, name));

// 固定子槽位到 MathML 标签的声明式映射
const SLOT_MAP: Record<string, [string, string[], Record<string, string>?]> = {
  sSup: ['msup', ['e', 'sup']],
  sSub: ['msub', ['e', 'sub']],
  sSubSup: ['msubsup', ['e', 'sub', 'sup']],
  limLow: ['munder', ['e', 'lim']],
  limUpp: ['mover', ['e', 'lim']],
  borderBox: ['menclose', ['e'], { notation: 'box' }],
  phant: ['mphantom', ['e']],
};

function convertNode(el: Element): string {
  const name = localName(el);
  if (name === 'ctrlPr' || name.endsWith('Pr')) return '';
  if (PASS_THROUGH.has(name)) return convertChildren(el);
  const slot = SLOT_MAP[name];
  if (slot) return tag(slot[0], slot[1].map(k => child(el, k)).join(''), slot[2]);

  switch (name) {
    case 'r': {
      const rPr = findChild(el, 'rPr');
      const text = childEls(el).filter(c => localName(c) === 't').map(c => c.textContent ?? '').join('');
      return text ? tokenizeRun(text, STYLE_MAP[attrVal(rPr, 'sty') ?? ''], Boolean(rPr && findChild(rPr, 'nor'))) : '';
    }
    case 'f': {
      const type = attrVal(findChild(el, 'fPr'), 'type');
      const num = child(el, 'num'), den = child(el, 'den');
      if (type === 'noBar') return tag('mfrac', num + den, { linethickness: '0' });
      return type === 'lin' || type === 'skw' ? tag('mrow', num + tag('mo', '/') + den) : tag('mfrac', num + den);
    }
    case 'rad': {
      const degHide = attrVal(findChild(el, 'radPr'), 'degHide');
      const degEl = findChild(el, 'deg');
      const base = child(el, 'e');
      const hasDeg = degHide !== '1' && degHide !== 'on' && degHide !== 'true' && Boolean(degEl?.textContent?.trim());
      return hasDeg ? tag('mroot', base + convertChildren(degEl)) : tag('msqrt', base);
    }
    case 'sPre':
      return tag('mmultiscripts', child(el, 'e') + tag('mprescripts', '') + child(el, 'sub') + child(el, 'sup'));
    case 'nary': {
      const pr = findChild(el, 'naryPr');
      const chr = attrVal(pr, 'chr') || '∫';
      const undOvr = (attrVal(pr, 'limLoc') || (/^[∫∬∭∮]$/.test(chr) ? 'subSup' : 'undOvr')) === 'undOvr';
      const subEl = findChild(el, 'sub'), supEl = findChild(el, 'sup');
      const hide = (k: string) => { const v = attrVal(pr, k); return v === '1' || v === 'on'; };
      const hasSub = !hide('subHide') && Boolean(subEl && childEls(subEl).length);
      const hasSup = !hide('supHide') && Boolean(supEl && childEls(supEl).length);
      const op = tag('mo', esc(chr));
      const head = hasSub && hasSup
        ? tag(undOvr ? 'munderover' : 'msubsup', op + convertChildren(subEl) + convertChildren(supEl))
        : hasSub ? tag(undOvr ? 'munder' : 'msub', op + convertChildren(subEl))
        : hasSup ? tag(undOvr ? 'mover' : 'msup', op + convertChildren(supEl))
        : op;
      return tag('mrow', head + child(el, 'e'));
    }
    case 'd': {
      const pr = findChild(el, 'dPr');
      const beg = attrVal(pr, 'begChr') ?? '(', end = attrVal(pr, 'endChr') ?? ')', sep = attrVal(pr, 'sepChr') ?? '|';
      const inner: string[] = [];
      if (beg) inner.push(tag('mo', esc(beg), { fence: 'true', stretchy: 'true' }));
      childEls(el).filter(c => localName(c) === 'e').forEach((item, i) => {
        if (i > 0 && sep) inner.push(tag('mo', esc(sep), { separator: 'true' }));
        inner.push(convertChildren(item));
      });
      if (end) inner.push(tag('mo', esc(end), { fence: 'true', stretchy: 'true' }));
      return tag('mrow', inner.join(''));
    }
    case 'm':
      return tag('mtable', childEls(el).filter(c => localName(c) === 'mr')
        .map(mr => tag('mtr', childEls(mr).filter(c => localName(c) === 'e').map(c => tag('mtd', convertChildren(c))).join(''))).join(''));
    case 'eqArr':
      return tag('mtable', childEls(el).filter(c => localName(c) === 'e').map(r => tag('mtr', tag('mtd', convertChildren(r)))).join(''), { columnalign: 'left' });
    case 'acc':
      return tag('mover', child(el, 'e') + tag('mo', esc(attrVal(findChild(el, 'accPr'), 'chr') || '\u0302'), { accent: 'true' }), { accent: 'true' });
    case 'bar':
    case 'groupChr': {
      const pr = findChild(el, `${name}Pr`);
      const chr = name === 'bar' ? '¯' : (attrVal(pr, 'chr') || '⏟');
      const pos = attrVal(pr, 'pos') || (name === 'bar' ? 'top' : 'bot');
      return tag(pos === 'top' ? 'mover' : 'munder', child(el, 'e') + tag('mo', esc(chr), { stretchy: 'true' }));
    }
    case 'func':
      return tag('mrow', child(el, 'fName') + tag('mo', '&#x2061;') + child(el, 'e'));
    default:
      return convertChildren(el);
  }
}

export function convertOmmlElementToMathml(el: Element): { mathml: string; display: 'block' | 'inline'; plainText: string } {
  const isBlock = localName(el) === 'oMathPara';
  const display: 'block' | 'inline' = isBlock ? 'block' : 'inline';
  let inner: string;
  if (isBlock) {
    const mathNodes = childEls(el).filter(c => localName(c) === 'oMath');
    inner = mathNodes.length > 1
      ? tag('mtable', mathNodes.map(n => tag('mtr', tag('mtd', convertChildren(n)))).join(''))
      : convertChildren(mathNodes[0] ?? el);
  } else {
    inner = convertChildren(el);
  }
  return {
    mathml: `<math xmlns="${MATHML_NS}" display="${display}">${inner}</math>`,
    display,
    plainText: (el.textContent ?? '').replace(/\s+/g, ' ').trim(),
  };
}

export async function preprocessDocxOmml(buffer: ArrayBuffer): Promise<{ buffer: ArrayBuffer; formulas: Map<string, OmmlFormulaEntry> }> {
  const formulas = new Map<string, OmmlFormulaEntry>();
  const zip = await JSZip.loadAsync(buffer);
  const xmlFiles = Object.keys(zip.files).filter(name => /^word\/(document|footnotes|endnotes|header\d+|footer\d+)\.xml$/i.test(name));
  let changed = false, seq = 0;
  const parser = new DOMParser();
  const serializer = new XMLSerializer();

  for (const fileName of xmlFiles) {
    const xmlText = await zip.file(fileName)?.async('string');
    if (!xmlText?.includes('oMath')) continue;
    const doc = parser.parseFromString(xmlText, 'application/xml');
    if (doc.querySelector('parsererror')) continue;

    const mathNodes: Element[] = [];
    const collect = (node: Element) => {
      for (const el of childEls(node)) {
        const ln = localName(el);
        if (ln === 'oMathPara' || ln === 'oMath') mathNodes.push(el);
        else collect(el);
      }
    };
    collect(doc.documentElement);
    if (!mathNodes.length) continue;

    for (const mathEl of mathNodes) {
      if (!mathEl.parentNode) continue;
      const token = `[[PDFREADER_OMML_${seq++}]]`;
      formulas.set(token, { token, ...convertOmmlElementToMathml(mathEl) });
      const run = doc.createElementNS(W_NS, 'w:r');
      const textEl = doc.createElementNS(W_NS, 'w:t');
      textEl.textContent = token;
      run.appendChild(textEl);
      mathEl.parentNode.replaceChild(run, mathEl);
      changed = true;
    }
    zip.file(fileName, serializer.serializeToString(doc));
  }

  return changed
    ? { buffer: await zip.generateAsync({ type: 'arraybuffer', compression: 'STORE' }), formulas }
    : { buffer, formulas };
}

function buildSafeMathmlDom(mathml: string, parser: DOMParser): Node | null {
  const doc = parser.parseFromString(mathml, 'application/xml');
  const root = doc.documentElement;
  if (!root || doc.querySelector('parsererror') || localName(root) !== 'math') return null;
  const cloneSafe = (source: Node): Node | null => {
    if (source.nodeType === Node.TEXT_NODE) return document.createTextNode(source.textContent ?? '');
    if (source.nodeType !== Node.ELEMENT_NODE) return null;
    const el = source as Element;
    const ln = localName(el).toLowerCase();
    if (!ALLOWED_TAGS.has(ln)) return null;
    const target = document.createElementNS(MATHML_NS, ln);
    for (const attr of Array.from(el.attributes)) {
      const k = attr.name.toLowerCase();
      if (ALLOWED_ATTRS.has(k)) target.setAttribute(k, attr.value);
    }
    for (let c = el.firstChild; c; c = c.nextSibling) {
      const sc = cloneSafe(c);
      if (sc) target.appendChild(sc);
    }
    return target;
  };
  return cloneSafe(root);
}

export function hydrateOmmlPlaceholders(container: HTMLElement, formulas: Map<string, OmmlFormulaEntry>): number {
  if (!formulas.size) return 0;
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const targetNodes: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeValue?.includes('[[PDFREADER_OMML_')) targetNodes.push(node as Text);
  }
  let hydrated = 0;
  const parser = new DOMParser();
  for (const textNode of targetNodes) {
    const raw = textNode.nodeValue ?? '';
    TOKEN_RE.lastIndex = 0;
    let lastIndex = 0, match: RegExpExecArray | null;
    const fragment = document.createDocumentFragment();
    while ((match = TOKEN_RE.exec(raw)) !== null) {
      if (match.index > lastIndex) fragment.appendChild(document.createTextNode(raw.slice(lastIndex, match.index)));
      const entry = formulas.get(match[0]);
      if (entry) {
        const wrapper = document.createElement('span');
        wrapper.className = entry.display === 'block' ? 'word-math-block' : 'word-math-inline';
        wrapper.dataset.ommlFormula = 'true';
        if (entry.plainText) wrapper.title = entry.plainText;
        const mathDom = buildSafeMathmlDom(entry.mathml, parser);
        if (mathDom) { wrapper.appendChild(mathDom); hydrated++; }
        else wrapper.textContent = entry.plainText || '[公式]';
        fragment.appendChild(wrapper);
      } else {
        fragment.appendChild(document.createTextNode(match[0]));
      }
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < raw.length) fragment.appendChild(document.createTextNode(raw.slice(lastIndex)));
    textNode.parentNode?.replaceChild(fragment, textNode);
  }
  return hydrated;
}
