export interface PdfTextItem {
  str: string
  x: number
  y: number
  width: number
  height: number
  fontName?: string
}

interface TextLine {
  anchorY: number
  items: PdfTextItem[]
}

const LINE_Y_TOLERANCE = 4
const ITEM_GAP_THRESHOLD = 2
const CENTER_BAND_START = 0.42
const CENTER_BAND_END = 0.58
const MAX_CENTER_ITEM_RATIO = 0.08

function isPageNumber(text: string): boolean {
  return /^[ \t]*(?:\d{1,4}|Trang[ \t]+\d{1,4}|-[ \t]*\d{1,4}[ \t]*-|\d{1,4}[ \t]*\/[ \t]*\d{1,4})[ \t]*$/i.test(
    text,
  )
}

function isHeaderOrFooterPageNumber(
  item: PdfTextItem,
  pageHeight: number,
): boolean {
  const nearTop = item.y > pageHeight * 0.94
  const nearBottom = item.y < pageHeight * 0.05
  return (nearTop || nearBottom) && isPageNumber(item.str)
}

function getRightEdge(item: PdfTextItem): number {
  return item.x + Math.max(0, item.width)
}

function isTwoColumnLayout(
  items: PdfTextItem[],
  pageWidth: number,
): boolean {
  if (items.length < 4) return false

  const middleStart = pageWidth * CENTER_BAND_START
  const middleEnd = pageWidth * CENTER_BAND_END
  const middle = pageWidth * 0.5
  const leftItems = items.filter((item) => item.x < middle).length
  const rightItems = items.length - leftItems
  const itemsInCenterBand = items.filter((item) => {
    const itemWidth = Math.max(0, item.width)
    if (itemWidth === 0) {
      return item.x >= middleStart && item.x <= middleEnd
    }
    return item.x < middleEnd && getRightEdge(item) > middleStart
  }).length
  const allowedCenterItems = Math.max(
    1,
    Math.ceil(items.length * MAX_CENTER_ITEM_RATIO),
  )

  return (
    leftItems >= 2 &&
    rightItems >= 2 &&
    itemsInCenterBand <= allowedCenterItems
  )
}

function groupItemsIntoLines(items: PdfTextItem[]): TextLine[] {
  const sortedItems = [...items].sort(
    (left, right) => right.y - left.y || left.x - right.x,
  )
  const lines: TextLine[] = []

  for (const item of sortedItems) {
    const currentLine = lines[lines.length - 1]
    if (
      currentLine &&
      Math.abs(currentLine.anchorY - item.y) <= LINE_Y_TOLERANCE
    ) {
      currentLine.items.push(item)
    } else {
      lines.push({ anchorY: item.y, items: [item] })
    }
  }

  return lines
}

function joinLineItems(items: PdfTextItem[]): string {
  const sortedItems = [...items].sort(
    (left, right) => left.x - right.x || right.y - left.y,
  )
  let text = ''
  let previousItem: PdfTextItem | undefined

  for (const item of sortedItems) {
    if (
      previousItem &&
      item.x - getRightEdge(previousItem) > ITEM_GAP_THRESHOLD &&
      !/\s$/.test(text) &&
      !/^\s/.test(item.str)
    ) {
      text += ' '
    }

    text += item.str
    previousItem = item
  }

  return text
}

function reconstructColumnLines(items: PdfTextItem[]): string[] {
  return groupItemsIntoLines(items).map((line) => joinLineItems(line.items))
}

export function reconstructPageLines(
  items: PdfTextItem[],
  pageWidth: number,
  pageHeight: number,
): string[] {
  if (
    !Number.isFinite(pageWidth) ||
    !Number.isFinite(pageHeight) ||
    pageWidth <= 0 ||
    pageHeight <= 0
  ) {
    throw new RangeError('Kích thước trang PDF phải là số dương hợp lệ.')
  }

  const bodyItems = items.filter(
    (item) =>
      item.str.length > 0 && !isHeaderOrFooterPageNumber(item, pageHeight),
  )

  if (!isTwoColumnLayout(bodyItems, pageWidth)) {
    return reconstructColumnLines(bodyItems)
  }

  const middle = pageWidth * 0.5
  const leftColumn = bodyItems.filter((item) => item.x < middle)
  const rightColumn = bodyItems.filter((item) => item.x >= middle)

  return [
    ...reconstructColumnLines(leftColumn),
    ...reconstructColumnLines(rightColumn),
  ]
}
