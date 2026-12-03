const MATHML_NAMESPACE = 'http://www.w3.org/1998/Math/MathML'
const OMML_NAMESPACE =
  'http://schemas.openxmlformats.org/officeDocument/2006/math'

const TRANSPARENT_ELEMENTS = new Set([
  'oMath',
  'oMathPara',
  'r',
  'e',
  'num',
  'den',
  'sup',
  'sub',
  'deg',
  'lim',
])

const PROPERTY_ELEMENTS = new Set([
  'accPr',
  'argPr',
  'ctrlPr',
  'fPr',
  'naryPr',
  'radPr',
  'rPr',
  'sSubPr',
  'sSubSupPr',
  'sSupPr',
])

const MATH_OPERATORS = new Set(
  Array.from('+-−=<>≤≥×÷*/^_()[]{}.,:;|!±∓∑∫√∞∈∉∩∪→⇒%'),
)

interface ElementChildren {
  e?: Element
  num?: Element
  den?: Element
  sup?: Element
  sub?: Element
  deg?: Element
}

function getLocalName(element: Element): string {
  return element.localName || element.tagName.split(':').pop() || element.tagName
}

function getChild(
  element: Element,
  name: keyof ElementChildren | string,
): Element | undefined {
  return Array.from(element.children).find(
    (child) => getLocalName(child) === name,
  )
}

function getDescendant(element: Element, name: string): Element | undefined {
  for (const child of Array.from(element.children)) {
    if (getLocalName(child) === name) return child
    const descendant = getDescendant(child, name)
    if (descendant) return descendant
  }
  return undefined
}

function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function isElement(node: Node): node is Element {
  return node.nodeType === Node.ELEMENT_NODE
}

function renderMathText(text: string): string {
  const output: string[] = []
  const tokenPattern =
    /[\p{L}_][\p{L}\p{N}_]*|\p{N}+(?:[.,]\p{N}+)*/gu
  let cursor = 0

  function renderLooseText(value: string): void {
    let whitespace = ''
    for (const character of Array.from(value)) {
      if (/\s/u.test(character)) {
        whitespace += character
        continue
      }

      if (whitespace) {
        output.push(`<mtext>${escapeXmlText(whitespace)}</mtext>`)
        whitespace = ''
      }

      const tag = MATH_OPERATORS.has(character) ? 'mo' : 'mi'
      output.push(`<${tag}>${escapeXmlText(character)}</${tag}>`)
    }

    if (whitespace) {
      output.push(`<mtext>${escapeXmlText(whitespace)}</mtext>`)
    }
  }

  for (const match of text.matchAll(tokenPattern)) {
    const token = match[0]
    const startIndex = match.index ?? cursor
    if (startIndex > cursor) {
      renderLooseText(text.slice(cursor, startIndex))
    }

    const tag = /^\p{N}/u.test(token) ? 'mn' : 'mi'
    output.push(`<${tag}>${escapeXmlText(token)}</${tag}>`)
    cursor = startIndex + token.length
  }

  if (cursor < text.length) {
    renderLooseText(text.slice(cursor))
  }

  return output.join('')
}

function renderChildren(element: Element): string {
  return Array.from(element.childNodes)
    .map((child) => {
      if (isElement(child)) return renderNode(child)
      if (child.nodeType === Node.TEXT_NODE && child.nodeValue?.trim()) {
        return `<mtext>${escapeXmlText(child.nodeValue)}</mtext>`
      }
      return ''
    })
    .join('')
}

function renderRow(element: Element | undefined): string {
  return `<mrow>${element ? renderChildren(element) : ''}</mrow>`
}

function getChildren(element: Element): ElementChildren {
  return {
    e: getChild(element, 'e'),
    num: getChild(element, 'num'),
    den: getChild(element, 'den'),
    sup: getChild(element, 'sup'),
    sub: getChild(element, 'sub'),
    deg: getChild(element, 'deg'),
  }
}

function getAttributeValue(element: Element | undefined, name: string): string {
  if (!element) return ''

  return (
    element.getAttributeNS(OMML_NAMESPACE, name) ??
    element.getAttribute(`m:${name}`) ??
    element.getAttribute(name) ??
    ''
  )
}

function renderNary(element: Element): string {
  const properties = getChild(element, 'naryPr')
  const characterElement = properties
    ? getDescendant(properties, 'chr')
    : undefined
  const operator =
    getAttributeValue(characterElement, 'val') ||
    (characterElement ? extractPlainTextFromOmml(characterElement) : '') ||
    '∑'
  const { e, sub, sup } = getChildren(element)
  let renderedOperator = `<mo>${escapeXmlText(operator)}</mo>`

  if (sub || sup) {
    const lowerLimit = renderRow(sub)
    const upperLimit = renderRow(sup)
    renderedOperator = `<munderover>${renderedOperator}${lowerLimit}${upperLimit}</munderover>`
  }

  return `${renderedOperator}${e ? renderChildren(e) : ''}`
}

function renderNode(element: Element): string {
  const name = getLocalName(element)
  const children = getChildren(element)

  switch (name) {
    case 't':
      return renderMathText(element.textContent ?? '')
    case 'f':
      return `<mfrac>${renderRow(children.num)}${renderRow(children.den)}</mfrac>`
    case 'sSup':
      return `<msup>${renderRow(children.e)}${renderRow(children.sup)}</msup>`
    case 'sSub':
      return `<msub>${renderRow(children.e)}${renderRow(children.sub)}</msub>`
    case 'sSubSup':
      return `<msubsup>${renderRow(children.e)}${renderRow(children.sub)}${renderRow(children.sup)}</msubsup>`
    case 'rad': {
      const radicand = renderRow(children.e)
      const degreeText = children.deg
        ? extractPlainTextFromOmml(children.deg)
        : ''
      return degreeText.trim()
        ? `<mroot>${radicand}${renderRow(children.deg)}</mroot>`
        : `<msqrt>${radicand}</msqrt>`
    }
    case 'nary':
      return renderNary(element)
    default:
      if (PROPERTY_ELEMENTS.has(name)) return ''
      if (TRANSPARENT_ELEMENTS.has(name)) return renderChildren(element)
      return `<mrow><mtext>${escapeXmlText(extractPlainTextFromOmml(element))}</mtext></mrow>`
  }
}

export function extractPlainTextFromOmml(ommlElement: Element): string {
  const textParts: string[] = []

  function visit(node: Node, insideTextElement: boolean): void {
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.nodeValue ?? ''
      if (insideTextElement || value.trim().length > 0) {
        textParts.push(value)
      }
      return
    }

    if (!isElement(node)) return
    const isTextElement = insideTextElement || getLocalName(node) === 't'
    for (const child of Array.from(node.childNodes)) {
      visit(child, isTextElement)
    }
  }

  visit(ommlElement, false)
  return textParts.join('')
}

export function convertOmmlNodeToMathml(ommlElement: Element): string {
  const contents = renderNode(ommlElement)
  return `<math xmlns="${MATHML_NAMESPACE}"><mrow>${contents}</mrow></math>`
}
