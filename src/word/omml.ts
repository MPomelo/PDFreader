import JSZip from 'jszip';

export const MATHML_NS = 'http://www.w3.org/1998/Math/MathML';
const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

export interface OmmlFormulaEntry {
  token: string;
  display: 'block' | 'inline';
  mathml: string;
  plainText: string;
}

const ALLOWED_MATHML_TAGS = new Set([
  'math', 'mrow', 'mi', 'mn', 'mo', 'mtext', 'mspace', 'mfrac', 'msqrt', 'mroot',
  'msub', 'msup', 'msubsup', 'munder', 'mover', 'munderover', 'mmultiscripts',
  'mprescripts', 'none', 'mtable', 'mtr', 'mtd', 'mstyle', 'mphantom', 'menclose',
]);

const ALLOWED_MATHML_ATTRS = new Set([
  'display', 'mathvariant', 'linethickness', 'accent', 'accentunder', 'stretchy',
  'symmetric', 'fence', 'separator', 'lspace', 'rspace', 'notation', 'columnalign',
]);

const OPERATOR_CHARS = new Set([
  '+', '-', '=', '<', '>', '/', '*', '!', ',', ';', ':', '|', '(', ')', '[', ']', '{', '}',
  '±', '∓', '×', '÷', '·', '⋅', '∘', '≤', '≥', '≠', '≈', '≡', '∼', '≃', '≅', '∝', '∞',
  '∈', '∉', '⊂', '⊃', '⊆', '⊇', '∪', '∩', '∅', '∀', '∃', '¬', '∧', '∨', '⇒', '⇔', '→', '←', '↔',
  '∂', '∇', '∑', '∏', '∫', '∬', '∭', '∮', '′', '″', '−', '⟨', '⟩', '‖', '⊥', '∥',
]);

function localName(node: Node | null | undefined): string {
  if (!node || node.nodeType !== 1) return '';
  const el = node as Element;
  return el.localName || el.nodeName.replace(/^[^:]+:/, '');
}

function childElements(el: Element): Element[] {
  const out: Element[] = [];
  for (let child = el.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 1) out.push(child as Element);
  }
  return out;
}

function findChild(el: Element, name: string): Element | undefined {
  for (let child = el.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 1 && localName(child) === name) return child as Element;
  }
  return undefined;
}

function findAttrVal(el: Element | undefined, propName: string): string | undefined {
  if (!el) return undefined;
  const prop = findChild(el, propName);
  if (!prop) return undefined;
  for (let i = 0; i < prop.attributes.length; i++) {
    const attr = prop.attributes[i];
    if (attr.localName === 'val' || attr.name.endsWith(':val') || attr.name === 'val') {
      return attr.value;
    }
  }
  return '';
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function tag(name: string, content: string, attrs?: Record<string, string | undefined>): string {
  let attrStr = '';
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== '') attrStr += ` ${k}="${escapeXml(v)}"`;
    }
  }
  return content ? `<${name}${attrStr}>${content}</${name}>` : `<${name}${attrStr}/>`;
}

function tokenizeRunText(text: string, variant?: string, forcePlain?: boolean): string {
  if (!text) return '';
  if (forcePlain) {
    return tag('mtext', escapeXml(text));
  }
  const tokens: string[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[0-9.]/.test(text[j])) j++;
      tokens.push(tag('mn', escapeXml(text.slice(i, j)), { mathvariant: variant }));
      i = j;
      continue;
    }
    if (OPERATOR_CHARS.has(ch)) {
      tokens.push(tag('mo', escapeXml(ch)));
      i += 1;
      continue;
    }
    tokens.push(tag('mi', escapeXml(ch), { mathvariant: variant }));
    i += 1;
  }
  if (!tokens.length) return tag('mspace', '');
  return tokens.length === 1 ? tokens[0] : tag('mrow', tokens.join(''));
}

function convertChildren(parent: Element | undefined): string {
  if (!parent) return tag('mrow', '');
  const parts: string[] = [];
  for (const child of childElements(parent)) {
    const converted = convertNode(child);
    if (converted) parts.push(converted);
  }
  if (parts.length === 0) return tag('mrow', '');
  return parts.length === 1 ? parts[0] : tag('mrow', parts.join(''));
}

function mapStyleVariant(sty?: string): string | undefined {
  switch (sty) {
    case 'p': return 'normal';
    case 'b': return 'bold';
    case 'bi': return 'bold-italic';
    case 'i': return 'italic';
    default: return undefined;
  }
}

function convertNode(el: Element): string {
  const name = localName(el);
  switch (name) {
    case 'oMath':
    case 'e':
    case 'num':
    case 'den':
    case 'sub':
    case 'sup':
    case 'deg':
    case 'lim':
    case 'fName':
    case 'box':
    case 'ctrlPr':
      return name === 'ctrlPr' ? '' : convertChildren(el);

    case 'r': {
      const rPr = findChild(el, 'rPr');
      const isNormal = Boolean(rPr && findChild(rPr, 'nor'));
      const variant = mapStyleVariant(findAttrVal(rPr, 'sty'));
      let text = '';
      for (const child of childElements(el)) {
        const cn = localName(child);
        if (cn === 't') text += child.textContent ?? '';
      }
      if (!text) return '';
      return tokenizeRunText(text, variant, isNormal);
    }

    case 'f': {
      const fPr = findChild(el, 'fPr');
      const type = findAttrVal(fPr, 'type');
      const num = convertChildren(findChild(el, 'num'));
      const den = convertChildren(findChild(el, 'den'));
      if (type === 'noBar') return tag('mfrac', num + den, { linethickness: '0' });
      if (type === 'lin' || type === 'skw') {
        return tag('mrow', num + tag('mo', '/') + den);
      }
      return tag('mfrac', num + den);
    }

    case 'rad': {
      const radPr = findChild(el, 'radPr');
      const degHide = findAttrVal(radPr, 'degHide');
      const degEl = findChild(el, 'deg');
      const base = convertChildren(findChild(el, 'e'));
      const hasDeg = degHide !== '1' && degHide !== 'on' && degHide !== 'true' && degEl && (degEl.textContent ?? '').trim().length > 0;
      if (hasDeg) {
        return tag('mroot', base + convertChildren(degEl));
      }
      return tag('msqrt', base);
    }

    case 'sSup': {
      const base = convertChildren(findChild(el, 'e'));
      const sup = convertChildren(findChild(el, 'sup'));
      return tag('msup', base + sup);
    }

    case 'sSub': {
      const base = convertChildren(findChild(el, 'e'));
      const sub = convertChildren(findChild(el, 'sub'));
      return tag('msub', base + sub);
    }

    case 'sSubSup': {
      const base = convertChildren(findChild(el, 'e'));
      const sub = convertChildren(findChild(el, 'sub'));
      const sup = convertChildren(findChild(el, 'sup'));
      return tag('msubsup', base + sub + sup);
    }

    case 'sPre': {
      const base = convertChildren(findChild(el, 'e'));
      const sub = convertChildren(findChild(el, 'sub'));
      const sup = convertChildren(findChild(el, 'sup'));
      return tag('mmultiscripts', base + tag('mprescripts', '') + sub + sup);
    }

    case 'nary': {
      const pr = findChild(el, 'naryPr');
      const chr = findAttrVal(pr, 'chr') || '∫';
      const limLoc = findAttrVal(pr, 'limLoc') || (chr === '∫' || chr === '∬' || chr === '∭' || chr === '∮' ? 'subSup' : 'undOvr');
      const subHide = findAttrVal(pr, 'subHide');
      const supHide = findAttrVal(pr, 'supHide');
      const subEl = findChild(el, 'sub');
      const supEl = findChild(el, 'sup');
      const hasSub = subHide !== '1' && subHide !== 'on' && subEl && childElements(subEl).length > 0;
      const hasSup = supHide !== '1' && supHide !== 'on' && supEl && childElements(supEl).length > 0;
      const op = tag('mo', escapeXml(chr));
      let head = op;
      if (hasSub && hasSup) {
        head = tag(limLoc === 'undOvr' ? 'munderover' : 'msubsup', op + convertChildren(subEl) + convertChildren(supEl));
      } else if (hasSub) {
        head = tag(limLoc === 'undOvr' ? 'munder' : 'msub', op + convertChildren(subEl));
      } else if (hasSup) {
        head = tag(limLoc === 'undOvr' ? 'mover' : 'msup', op + convertChildren(supEl));
      }
      const body = convertChildren(findChild(el, 'e'));
      return tag('mrow', head + body);
    }

    case 'd': {
      const pr = findChild(el, 'dPr');
      const beg = findAttrVal(pr, 'begChr') ?? '(';
      const end = findAttrVal(pr, 'endChr') ?? ')';
      const sep = findAttrVal(pr, 'sepChr') ?? '|';
      const items = childElements(el).filter(child => localName(child) === 'e');
      const inner: string[] = [];
      if (beg) inner.push(tag('mo', escapeXml(beg), { fence: 'true', stretchy: 'true' }));
      items.forEach((item, idx) => {
        if (idx > 0 && sep) inner.push(tag('mo', escapeXml(sep), { separator: 'true' }));
        inner.push(convertChildren(item));
      });
      if (end) inner.push(tag('mo', escapeXml(end), { fence: 'true', stretchy: 'true' }));
      return tag('mrow', inner.join(''));
    }

    case 'm': {
      const rows = childElements(el)
        .filter(child => localName(child) === 'mr')
        .map(mr => {
          const cells = childElements(mr)
            .filter(cell => localName(cell) === 'e')
            .map(cell => tag('mtd', convertChildren(cell)))
            .join('');
          return tag('mtr', cells);
        })
        .join('');
      return tag('mtable', rows);
    }

    case 'eqArr': {
      const rows = childElements(el)
        .filter(child => localName(child) === 'e')
        .map(row => tag('mtr', tag('mtd', convertChildren(row))))
        .join('');
      return tag('mtable', rows, { columnalign: 'left' });
    }

    case 'acc': {
      const pr = findChild(el, 'accPr');
      const chr = findAttrVal(pr, 'chr') || '\u0302';
      const base = convertChildren(findChild(el, 'e'));
      return tag('mover', base + tag('mo', escapeXml(chr), { accent: 'true' }), { accent: 'true' });
    }

    case 'bar': {
      const pr = findChild(el, 'barPr');
      const pos = findAttrVal(pr, 'pos') || 'top';
      const base = convertChildren(findChild(el, 'e'));
      const barOp = tag('mo', '¯', { stretchy: 'true' });
      return pos === 'bot' ? tag('munder', base + barOp) : tag('mover', base + barOp);
    }

    case 'limLow': {
      const base = convertChildren(findChild(el, 'e'));
      const lim = convertChildren(findChild(el, 'lim'));
      return tag('munder', base + lim);
    }

    case 'limUpp': {
      const base = convertChildren(findChild(el, 'e'));
      const lim = convertChildren(findChild(el, 'lim'));
      return tag('mover', base + lim);
    }

    case 'func': {
      const fnName = convertChildren(findChild(el, 'fName'));
      const arg = convertChildren(findChild(el, 'e'));
      return tag('mrow', fnName + tag('mo', '&#x2061;') + arg);
    }

    case 'groupChr': {
      const pr = findChild(el, 'groupChrPr');
      const chr = findAttrVal(pr, 'chr') || '⏟';
      const pos = findAttrVal(pr, 'pos') || 'bot';
      const base = convertChildren(findChild(el, 'e'));
      const op = tag('mo', escapeXml(chr), { stretchy: 'true' });
      return pos === 'top' ? tag('mover', base + op) : tag('munder', base + op);
    }

    case 'borderBox':
      return tag('menclose', convertChildren(findChild(el, 'e')), { notation: 'box' });

    case 'phant':
      return tag('mphantom', convertChildren(findChild(el, 'e')));

    default:
      if (name.endsWith('Pr')) return '';
      return convertChildren(el);
  }
}

/** 将单个 `<m:oMath>` 或 `<m:oMathPara>` XML Element 转换为标准 MathML XML 字符串 */
export function convertOmmlElementToMathml(el: Element): { mathml: string; display: 'block' | 'inline'; plainText: string } {
  const isBlock = localName(el) === 'oMathPara';
  const display: 'block' | 'inline' = isBlock ? 'block' : 'inline';
  let inner = '';
  if (isBlock) {
    const mathNodes = childElements(el).filter(child => localName(child) === 'oMath');
    if (mathNodes.length > 1) {
      const rows = mathNodes.map(node => tag('mtr', tag('mtd', convertChildren(node)))).join('');
      inner = tag('mtable', rows);
    } else if (mathNodes.length === 1) {
      inner = convertChildren(mathNodes[0]);
    } else {
      inner = convertChildren(el);
    }
  } else {
    inner = convertChildren(el);
  }
  const mathml = `<math xmlns="${MATHML_NS}" display="${display}">${inner}</math>`;
  const plainText = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
  return { mathml, display, plainText };
}

/** 扫描并预处理 .docx 中的 OMML 公式节点，替换为安全占位符以便在 docx-preview 后原位挂载原生 MathML */
export async function preprocessDocxOmml(buffer: ArrayBuffer): Promise<{
  buffer: ArrayBuffer;
  formulas: Map<string, OmmlFormulaEntry>;
}> {
  const formulas = new Map<string, OmmlFormulaEntry>();
  const zip = await JSZip.loadAsync(buffer);
  const xmlFiles = Object.keys(zip.files).filter(name =>
    /^word\/(document|footnotes|endnotes|header\d+|footer\d+)\.xml$/i.test(name),
  );

  let changed = false;
  let seq = 0;
  const parser = new DOMParser();
  const serializer = new XMLSerializer();

  for (const fileName of xmlFiles) {
    const file = zip.file(fileName);
    if (!file) continue;
    const xmlText = await file.async('string');
    if (!xmlText.includes('oMath')) continue;

    const doc = parser.parseFromString(xmlText, 'application/xml');
    if (doc.querySelector('parsererror')) continue;

    const mathNodes: Element[] = [];
    const collect = (node: Node) => {
      for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.nodeType !== 1) continue;
        const el = child as Element;
        const ln = localName(el);
        if (ln === 'oMathPara' || ln === 'oMath') {
          mathNodes.push(el);
          // 不再向内部递归，避免重复收集 oMathPara 内部的 oMath
          continue;
        }
        collect(el);
      }
    };
    collect(doc.documentElement);
    if (!mathNodes.length) continue;

    for (const mathEl of mathNodes) {
      const parent = mathEl.parentNode;
      if (!parent) continue;
      const converted = convertOmmlElementToMathml(mathEl);
      const token = `[[PDFREADER_OMML_${seq++}]]`;
      formulas.set(token, { token, ...converted });

      const run = doc.createElementNS(W_NS, 'w:r');
      const textEl = doc.createElementNS(W_NS, 'w:t');
      textEl.textContent = token;
      run.appendChild(textEl);
      parent.replaceChild(run, mathEl);
      changed = true;
    }

    zip.file(fileName, serializer.serializeToString(doc));
  }

  if (!changed) {
    return { buffer, formulas };
  }
  const patched = await zip.generateAsync({ type: 'arraybuffer', compression: 'STORE' });
  return { buffer: patched, formulas };
}

function buildSafeMathmlDom(mathml: string, parser: DOMParser): Node | null {
  const doc = parser.parseFromString(mathml, 'application/xml');
  const root = doc.documentElement;
  if (!root || doc.querySelector('parsererror') || localName(root) !== 'math') {
    return null;
  }

  const cloneSafe = (source: Node): Node | null => {
    if (source.nodeType === Node.TEXT_NODE) {
      return document.createTextNode(source.textContent ?? '');
    }
    if (source.nodeType !== Node.ELEMENT_NODE) return null;
    const el = source as Element;
    const ln = localName(el).toLowerCase();
    if (!ALLOWED_MATHML_TAGS.has(ln)) return null;
    const target = document.createElementNS(MATHML_NS, ln);
    for (let i = 0; i < el.attributes.length; i++) {
      const attr = el.attributes[i];
      const attrName = attr.name.toLowerCase();
      if (ALLOWED_MATHML_ATTRS.has(attrName)) {
        target.setAttribute(attrName, attr.value);
      }
    }
    for (let child = el.firstChild; child; child = child.nextSibling) {
      const safeChild = cloneSafe(child);
      if (safeChild) target.appendChild(safeChild);
    }
    return target;
  };

  return cloneSafe(root);
}

const TOKEN_RE = /\[\[PDFREADER_OMML_\d+\]\]/g;

/** 将 docx-preview 渲染容器中的 OMML 占位符替换为原生 MathML DOM */
export function hydrateOmmlPlaceholders(
  container: HTMLElement,
  formulas: Map<string, OmmlFormulaEntry>,
): number {
  if (!formulas.size) return 0;
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const targetNodes: Text[] = [];
  let node: Node | null;
  while ((node = walker.nextNode())) {
    if (node.nodeValue && node.nodeValue.includes('[[PDFREADER_OMML_')) {
      targetNodes.push(node as Text);
    }
  }

  let hydrated = 0;
  const parser = new DOMParser();
  for (const textNode of targetNodes) {
    const raw = textNode.nodeValue ?? '';
    TOKEN_RE.lastIndex = 0;
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    const fragment = document.createDocumentFragment();

    while ((match = TOKEN_RE.exec(raw)) !== null) {
      if (match.index > lastIndex) {
        fragment.appendChild(document.createTextNode(raw.slice(lastIndex, match.index)));
      }
      const entry = formulas.get(match[0]);
      if (entry) {
        const wrapper = document.createElement('span');
        wrapper.className = entry.display === 'block' ? 'word-math-block' : 'word-math-inline';
        wrapper.dataset.ommlFormula = 'true';
        if (entry.plainText) wrapper.title = entry.plainText;
        const mathDom = buildSafeMathmlDom(entry.mathml, parser);
        if (mathDom) {
          wrapper.appendChild(mathDom);
          hydrated++;
        } else {
          wrapper.textContent = entry.plainText || '[公式]';
        }
        fragment.appendChild(wrapper);
      } else {
        fragment.appendChild(document.createTextNode(match[0]));
      }
      lastIndex = match.index + match[0].length;
    }

    if (lastIndex < raw.length) {
      fragment.appendChild(document.createTextNode(raw.slice(lastIndex)));
    }
    textNode.parentNode?.replaceChild(fragment, textNode);
  }
  return hydrated;
}
