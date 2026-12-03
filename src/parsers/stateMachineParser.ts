import type { Option, Question } from '../types/quiz'
import { parseBulkAnswerKey, recalculateQuestionMeta } from '../utils/quizEditorHelpers'
import {
  classifyLine,
  detectExplicitQuestionMarkers,
  type LineClassification,
  type ParsedLine,
} from './lineClassifier'

type ParserState = 'IDLE' | 'IN_QUESTION' | 'IN_OPTION' | 'IN_ANSWER_SECTION'

interface QuestionBuilder {
  id: string
  originalNumber?: string
  section?: string
  rawText: string
  displayHtml: string
  imageIds: string[]
  options: Option[]
  answerLabel?: string
}

interface HtmlTag {
  name: string
  openingTag: string
}

const VOID_HTML_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
])

function updateOpenTags(stack: HtmlTag[], tag: string): void {
  const match = /^<\s*(\/?)\s*([a-z][\w:-]*)/i.exec(tag)
  if (!match) return

  const closing = match[1] === '/'
  const name = match[2].toLowerCase()

  if (closing) {
    for (let index = stack.length - 1; index >= 0; index -= 1) {
      if (stack[index].name === name) {
        stack.length = index
        return
      }
    }
    return
  }

  if (VOID_HTML_TAGS.has(name) || /\/\s*>$/.test(tag)) return
  stack.push({ name, openingTag: tag })
}

function sliceHtmlByVisibleRange(
  html: string,
  startIndex: number,
  endIndex: number,
): string {
  if (endIndex <= startIndex) return ''

  const tokens =
    html.match(
      /<!--[\s\S]*?-->|<\/?[^>]+>|&(?:#\d+|#x[\da-f]+|[a-z][\da-z]+);|[\s\S]/gi,
    ) ?? []
  const openTags: HtmlTag[] = []
  let visibleIndex = 0
  let started = false
  let result = ''

  for (const token of tokens) {
    if (token.startsWith('<')) {
      if (visibleIndex < startIndex) {
        updateOpenTags(openTags, token)
        continue
      }
      if (visibleIndex >= endIndex) break

      if (!started) {
        result += openTags.map((tag) => tag.openingTag).join('')
        started = true
      }
      result += token
      updateOpenTags(openTags, token)
      continue
    }

    if (visibleIndex >= startIndex && !started) {
      result += openTags.map((tag) => tag.openingTag).join('')
      started = true
    }
    if (visibleIndex >= startIndex && visibleIndex < endIndex) {
      result += token
    }

    visibleIndex += 1
    if (visibleIndex >= endIndex) break
  }

  if (started) {
    result += openTags
      .slice()
      .reverse()
      .map((tag) => `</${tag.name}>`)
      .join('')
  }
  return result
}

function appendText(current: string, value: string): string {
  return current.length === 0 ? value : `${current}\n${value}`
}

function appendUniqueImages(target: string[], imageIds: string[]): void {
  for (const imageId of imageIds) {
    if (!target.includes(imageId)) target.push(imageId)
  }
}

function mergeFragmentedQuestions(questions: Question[]): Question[] {
  const mergedQuestions: Question[] = []

  for (let index = 0; index < questions.length; index += 1) {
    const question = questions[index]
    if (!question) continue

    const nextQuestion = questions[index + 1]
    if (
      question.options.length === 0 &&
      nextQuestion &&
      !nextQuestion.originalNumber?.trim() &&
      nextQuestion.options.length > 0
    ) {
      const mergedQuestion = recalculateQuestionMeta({
        ...question,
        rawText: [question.rawText, nextQuestion.rawText]
          .filter((text) => text.length > 0)
          .join('\n'),
        displayHtml: [question.displayHtml, nextQuestion.displayHtml]
          .filter((html) => html.length > 0)
          .join('\n'),
        imageIds: [
          ...new Set([...question.imageIds, ...nextQuestion.imageIds]),
        ],
        options: nextQuestion.options,
        correctOptionId: nextQuestion.correctOptionId,
        parseWarnings: [
          ...new Set([...question.parseWarnings, ...nextQuestion.parseWarnings]),
        ],
      })

      mergedQuestions.push(mergedQuestion)
      index += 1
      continue
    }

    mergedQuestions.push(question)
  }

  return mergedQuestions.map((question, orderIndex) => ({
    ...question,
    orderIndex,
  }))
}

function getContentEndBeforeMarker(text: string, markerIndex: number): number {
  let endIndex = markerIndex
  while (endIndex > 0 && /[ \t]/.test(text[endIndex - 1])) {
    endIndex -= 1
  }
  return endIndex
}

function createOption(
  label: string,
  rawText: string,
  displayHtml: string,
  imageIds: string[],
  isHighlighted: boolean,
): Option {
  return {
    id: crypto.randomUUID(),
    label,
    rawText,
    displayHtml,
    imageIds: [...new Set(imageIds)],
    ...(isHighlighted ? { isAutoDetectedCorrect: true } : {}),
  }
}

function appendQuestionContent(
  question: QuestionBuilder,
  text: string,
  html: string,
  imageIds: string[],
): void {
  question.rawText = appendText(question.rawText, text)
  question.displayHtml = appendText(question.displayHtml, html)
  appendUniqueImages(question.imageIds, imageIds)
}

function appendOptionContent(
  option: Option,
  text: string,
  html: string,
  imageIds: string[],
  isHighlighted: boolean,
): Option {
  return {
    ...option,
    rawText: appendText(option.rawText, text),
    displayHtml: appendText(option.displayHtml, html),
    imageIds: [...new Set([...option.imageIds, ...imageIds])],
    ...(isHighlighted ? { isAutoDetectedCorrect: true } : {}),
  }
}

function getOptionIdByLabel(options: Option[], label: string): string | null {
  return (
    options.find(
      (option) => option.label.toUpperCase() === label.toUpperCase(),
    )?.id ?? null
  )
}

export function parseLinesToQuestions(lines: ParsedLine[]): {
  questions: Question[]
  unparsedBlocks: string[]
} {
  const questions: Question[] = []
  const unparsedBlocks: string[] = []
  const answerKeyLines: string[] = []
  const fileUsesExplicitMarkers = detectExplicitQuestionMarkers(lines)
  let state: ParserState = 'IDLE'
  let currentSection: string | undefined
  let currentQuestion: QuestionBuilder | undefined
  let currentOption: Option | undefined
  let unparsedBuffer = ''

  function collectUnparsed(text: string): void {
    unparsedBuffer = appendText(unparsedBuffer, text)
  }

  function flushUnparsed(): void {
    if (unparsedBuffer.length > 0) unparsedBlocks.push(unparsedBuffer)
    unparsedBuffer = ''
  }

  function flushOption(): void {
    if (!currentQuestion || !currentOption) return
    currentQuestion.options.push(currentOption)
    currentOption = undefined
  }

  function flushQuestion(): void {
    if (!currentQuestion) return
    flushOption()

    const inlineAnswerOptionId = currentQuestion.answerLabel
      ? getOptionIdByLabel(currentQuestion.options, currentQuestion.answerLabel)
      : null
    const highlightedOptions = currentQuestion.options.filter(
      (option) => option.isAutoDetectedCorrect,
    )
    const correctOptionId =
      inlineAnswerOptionId ??
      (highlightedOptions.length === 1 ? highlightedOptions[0].id : null)

    const question: Question = recalculateQuestionMeta({
      id: currentQuestion.id,
      orderIndex: questions.length,
      ...(currentQuestion.originalNumber
        ? { originalNumber: currentQuestion.originalNumber }
        : {}),
      ...(currentQuestion.section ? { section: currentQuestion.section } : {}),
      rawText: currentQuestion.rawText,
      displayHtml: currentQuestion.displayHtml,
      imageIds: currentQuestion.imageIds,
      options: currentQuestion.options,
      correctOptionId,
      lockShuffleOptions: false,
      confidenceScore: 0,
      parseWarnings: [],
    })

    questions.push(question)
    currentQuestion = undefined
    currentOption = undefined
  }

  function beginQuestion(
    classification: Extract<LineClassification, { type: 'QUESTION_START' }>,
    line: ParsedLine,
  ): void {
    currentQuestion = {
      id: crypto.randomUUID(),
      ...(classification.originalNumber
        ? { originalNumber: classification.originalNumber }
        : {}),
      ...(currentSection ? { section: currentSection } : {}),
      rawText: '',
      displayHtml: '',
      imageIds: [],
      options: [],
    }
    appendQuestionContent(
      currentQuestion,
      classification.contentText,
      classification.contentHtml,
      line.imageIds,
    )
    state = 'IN_QUESTION'
  }

  function beginOption(
    label: string,
    rawText: string,
    html: string,
    imageIds: string[],
    isHighlighted: boolean,
  ): void {
    if (!currentQuestion) return
    flushOption()
    currentOption = createOption(
      label,
      rawText,
      html,
      imageIds,
      isHighlighted,
    )
    state = 'IN_OPTION'
  }

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (!line) continue

    if (state === 'IN_ANSWER_SECTION') {
      answerKeyLines.push(line.text)
      continue
    }

    const isInsideQuestionWithoutOptions = Boolean(
      currentQuestion !== undefined && currentQuestion.options.length === 0,
    )
    const classification = classifyLine(line, lines[index + 1], {
      isInsideQuestionWithoutOptions,
      fileUsesExplicitMarkers,
    })

    switch (classification.type) {
      case 'SECTION': {
        flushQuestion()
        flushUnparsed()
        currentSection = classification.title
        state = 'IDLE'
        break
      }
      case 'QUESTION_START': {
        flushQuestion()
        flushUnparsed()
        beginQuestion(classification, line)
        break
      }
      case 'OPTION_START': {
        if (!currentQuestion) {
          collectUnparsed(line.text)
          break
        }

        const markers = classification.inlineOptionMarkers ?? []

        beginOption(
          classification.label,
          classification.contentText,
          classification.contentHtml,
          line.imageIds,
          line.isHighlighted === true,
        )

        for (let markerIndex = 0; markerIndex < markers.length; markerIndex += 1) {
          const marker = markers[markerIndex]
          if (!marker) continue
          const nextMarker = markers[markerIndex + 1]
          const contentEnd = nextMarker
            ? getContentEndBeforeMarker(line.text, nextMarker.markerIndex)
            : line.text.length

          beginOption(
            marker.label,
            line.text.slice(marker.contentStartIndex, contentEnd),
            sliceHtmlByVisibleRange(
              line.html,
              marker.contentStartIndex,
              contentEnd,
            ),
            [],
            line.isHighlighted === true,
          )
        }
        break
      }
      case 'INLINE_ANSWER': {
        if (currentQuestion) {
          currentQuestion.answerLabel = classification.answerLabel
        } else {
          collectUnparsed(line.text)
        }
        break
      }
      case 'ANSWER_TABLE_HEADER': {
        flushQuestion()
        flushUnparsed()
        state = 'IN_ANSWER_SECTION'
        break
      }
      case 'CONTINUATION': {
        if (currentOption) {
          currentOption = appendOptionContent(
            currentOption,
            classification.text,
            classification.html,
            line.imageIds,
            line.isHighlighted === true,
          )
        } else if (currentQuestion) {
          appendQuestionContent(
            currentQuestion,
            classification.text,
            classification.html,
            line.imageIds,
          )
        } else {
          collectUnparsed(classification.text)
        }
        break
      }
    }
  }

  flushQuestion()
  flushUnparsed()

  let finalQuestions = mergeFragmentedQuestions(questions)
  if (answerKeyLines.length > 0 && finalQuestions.length > 0) {
    const { updatedQuestions } = parseBulkAnswerKey(
      answerKeyLines.join('\n'),
      finalQuestions,
    )
    finalQuestions = updatedQuestions
  }

  return { questions: finalQuestions, unparsedBlocks }
}
