import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import {
  BookOpen,
  Check,
  Clock3,
  Database,
  Download,
  Eye,
  FileUp,
  Image as ImageIcon,
  LoaderCircle,
  Moon,
  Play,
  Plus,
  Shuffle,
  Sun,
  Trash2,
  X,
} from 'lucide-react'
import JSZip from 'jszip'
import { MOCK_QUIZ } from './data/mockQuiz'
import { QuizPlayerPage } from './pages/QuizPlayerPage'
import { QuizResultPage } from './pages/QuizResultPage'
import {
  deleteQuizCascade,
  getAllQuizzes,
  getQuizById,
  saveQuizWithMedia,
} from './db/quizRepo'
import { requestPersistentStorage } from './db/kumoDb'
import type { MediaAsset, Question, Quiz, QuizAttempt } from './types/quiz'
import { useMediaUrls } from './hooks/useMediaUrls'
import { exportQuizToZip, importQuizFromZip } from './utils/backup'
import {
  prepareSessionQuestions,
  type QuizSessionConfig,
} from './utils/quizSession'

const PUBLIC_QUIZ_FILES = ['phap-luat.zip']
const PUBLIC_QUIZ_STORAGE_KEY = 'kumo_imported_public_files'

const FileDropzone = lazy(async () => {
  const module = await import('./components/FileDropzone')
  return { default: module.FileDropzone }
})
const QuizReviewPage = lazy(() => import('./pages/QuizReviewPage'))

type Theme = 'light' | 'dark'
type PersistStatus = 'checking' | 'granted' | 'not-granted' | 'error'
type QuizDetails = Awaited<ReturnType<typeof getQuizById>>
type Screen = 'home' | 'review' | 'playing' | 'result'

interface RunningSession {
  sourceQuiz: Quiz
  playerQuiz: Quiz
  mediaAssets: MediaAsset[]
  playerConfig: QuizSessionConfig
  sourceConfig: QuizSessionConfig
}

interface CompletedSession {
  quiz: Quiz
  mediaAssets: MediaAsset[]
  attempt: QuizAttempt
  sessionQuestions: Question[]
  sourceConfig: QuizSessionConfig
}

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>
}

interface StartupImportResult {
  quizzes: Quiz[]
  importedCount: number
  failures: string[]
  importedQuizId: string | null
  sharedImportNotice: string | null
}

function getInitialTheme(): Theme {
  const savedTheme = window.localStorage.getItem('kumoquiz-theme')
  if (savedTheme === 'light' || savedTheme === 'dark') return savedTheme
  return window.matchMedia('(prefers-color-scheme: dark)').matches
    ? 'dark'
    : 'light'
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Đã xảy ra lỗi không xác định.'
}

async function fetchSharedZip(importUrl: string): Promise<Blob> {
  const sources = [
    { label: 'liên kết gốc', url: importUrl },
    {
      label: 'CORS proxy corsproxy.io',
      url: `https://corsproxy.io/?${encodeURIComponent(importUrl)}`,
    },
    {
      label: 'CORS proxy AllOrigins',
      url: `https://api.allorigins.win/raw?url=${encodeURIComponent(importUrl)}`,
    },
  ]
  const failures: string[] = []

  for (const source of sources) {
    try {
      const response = await fetch(source.url)
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`.trim())
      }
      return await response.blob()
    } catch (cause) {
      failures.push(`${source.label}: ${getErrorMessage(cause)}`)
    }
  }

  throw new Error(`Không thể tải file ZIP. ${failures.join(' · ')}`)
}

async function fetchPublicQuiz(fileName: string): Promise<Blob> {
  const response = await fetch(
    `${import.meta.env.BASE_URL}quizzes/${fileName}`,
  )
  if (!response.ok) {
    throw new Error('Không tìm thấy bộ đề này trên hệ thống.')
  }
  return response.blob()
}

function normalizeSharedFileName(importParam: string): string {
  const fileName = importParam.split(/[\\/]/).pop()?.trim() ?? ''
  if (!fileName || fileName === '.' || fileName === '..') {
    throw new Error('Tên file bộ đề được chia sẻ không hợp lệ.')
  }
  const normalizedFileName = /\.zip$/i.test(fileName)
    ? fileName
    : `${fileName}.zip`
  if (!/^[\p{L}\p{N}_.-]+$/u.test(normalizedFileName)) {
    throw new Error('Tên file bộ đề được chia sẻ không hợp lệ.')
  }
  return normalizedFileName
}

async function getQuizIdentityFromZip(
  file: File,
): Promise<{ id: string; title: string } | undefined> {
  let zip: JSZip
  try {
    zip = await JSZip.loadAsync(file, { checkCRC32: true })
  } catch {
    return undefined
  }

  const quizFile = zip.file('quiz.json')
  if (!quizFile || quizFile.dir) return undefined

  let parsedQuiz: unknown
  try {
    parsedQuiz = JSON.parse(await quizFile.async('string'))
  } catch {
    return undefined
  }
  if (
    typeof parsedQuiz !== 'object' ||
    parsedQuiz === null ||
    !('id' in parsedQuiz) ||
    typeof parsedQuiz.id !== 'string' ||
    !('title' in parsedQuiz) ||
    typeof parsedQuiz.title !== 'string'
  ) {
    return undefined
  }
  return { id: parsedQuiz.id, title: parsedQuiz.title }
}

function getImportedPublicFiles(): string[] {
  const storedFiles = window.localStorage.getItem(PUBLIC_QUIZ_STORAGE_KEY)
  if (!storedFiles) return []

  let parsedFiles: unknown
  try {
    parsedFiles = JSON.parse(storedFiles)
  } catch (cause) {
    throw new Error(
      `Không thể đọc danh sách bộ đề công khai đã nhập: ${getErrorMessage(cause)}`,
      { cause },
    )
  }
  if (
    !Array.isArray(parsedFiles) ||
    !parsedFiles.every((fileName) => typeof fileName === 'string')
  ) {
    throw new Error('Danh sách bộ đề công khai đã nhập không hợp lệ.')
  }
  return parsedFiles
}

function hasPendingStartupImport(): boolean {
  if (new URLSearchParams(window.location.search).has('import')) return true
  try {
    const importedFiles = getImportedPublicFiles()
    return PUBLIC_QUIZ_FILES.some((fileName) => !importedFiles.includes(fileName))
  } catch {
    return true
  }
}

async function loadStartupQuizzes(
  hasSharedImport: boolean,
  importParam: string,
): Promise<StartupImportResult> {
  const failures: string[] = []
  const importedThisRun = new Set<string>()
  let importedPublicFiles = new Set<string>()
  let canTrackPublicImports = true
  let importedCount = 0
  let importedQuizId: string | null = null
  let sharedImportNotice: string | null = null

  try {
    importedPublicFiles = new Set(getImportedPublicFiles())
  } catch (cause) {
    canTrackPublicImports = false
    failures.push(getErrorMessage(cause))
  }

  function markPublicFileImported(fileName: string): void {
    if (!PUBLIC_QUIZ_FILES.includes(fileName)) return
    importedThisRun.add(fileName)
    if (!canTrackPublicImports) return

    importedPublicFiles.add(fileName)
    try {
      window.localStorage.setItem(
        PUBLIC_QUIZ_STORAGE_KEY,
        JSON.stringify(Array.from(importedPublicFiles)),
      )
    } catch (cause) {
      canTrackPublicImports = false
      failures.push(
        `Không thể lưu trạng thái bộ đề công khai "${fileName}": ${getErrorMessage(cause)}`,
      )
    }
  }

  if (hasSharedImport) {
    try {
      if (!importParam) {
        throw new Error('Liên kết chia sẻ không có tên file để tải.')
      }
      const isHttpUrl = importParam.toLowerCase().startsWith('http')
      const fileName = isHttpUrl
        ? 'shared-quiz.zip'
        : normalizeSharedFileName(importParam)
      const blob = isHttpUrl
        ? await fetchSharedZip(importParam)
        : await fetchPublicQuiz(fileName)
      const file = new File([blob], fileName, { type: 'application/zip' })
      const identity = await getQuizIdentityFromZip(file)
      const existingQuizzes = identity ? await getAllQuizzes() : []
      const existingById = existingQuizzes.find(
        (quiz) => quiz.id === identity?.id,
      )
      const normalizedTitle = identity?.title.trim().replace(/\s+/g, ' ').toLowerCase()
      const existingByTitle =
        existingById ||
        existingQuizzes.find(
          (quiz) =>
            quiz.title.trim().replace(/\s+/g, ' ').toLowerCase() ===
            normalizedTitle,
        )

      if (existingByTitle && !existingById) {
        importedQuizId = existingByTitle.id
        sharedImportNotice =
          'Bộ đề cùng tên đã có sẵn; đang mở bộ đề đó.'
      } else {
        const importedQuiz = await importQuizFromZip(file, Boolean(existingById))
        importedQuizId = importedQuiz.id
        importedCount += 1
        sharedImportNotice = 'Đã nhận bộ đề thành công!'
      }

      const importedName = isHttpUrl
        ? new URL(importParam).pathname.split('/').pop() ?? ''
        : fileName
      markPublicFileImported(importedName)
    } catch (cause) {
      failures.push(
        `Không thể nhập bộ đề từ liên kết chia sẻ: ${getErrorMessage(cause)}`,
      )
    }
  }

  if (canTrackPublicImports) {
    for (const fileName of PUBLIC_QUIZ_FILES) {
      if (
        importedPublicFiles.has(fileName) ||
        importedThisRun.has(fileName)
      ) {
        continue
      }

      try {
        const blob = await fetchPublicQuiz(fileName)
        await importQuizFromZip(
          new File([blob], fileName, { type: 'application/zip' }),
        )
        importedCount += 1
        markPublicFileImported(fileName)
        if (!canTrackPublicImports) break
      } catch (cause) {
        failures.push(
          `Không thể tự động tải bộ đề "${fileName}": ${getErrorMessage(cause)}`,
        )
      }
    }
  }

  let quizzes: Quiz[] = []
  try {
    quizzes = await getAllQuizzes()
  } catch (cause) {
    failures.push(`Không thể tải danh sách bộ đề: ${getErrorMessage(cause)}`)
  }

  return {
    quizzes,
    importedCount,
    failures,
    importedQuizId,
    sharedImportNotice,
  }
}

function formatUpdatedAt(timestamp: number): string {
  return new Intl.DateTimeFormat('vi-VN', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(timestamp))
}

function createBlankQuiz(): Quiz {
  const now = Date.now()
  const labels = ['A', 'B', 'C', 'D']

  return {
    id: crypto.randomUUID(),
    title: 'Đề trống mới',
    sourceFileName: 'de-trong',
    sourceFileType: 'manual',
    createdAt: now,
    updatedAt: now,
    unparsedBlocks: [],
    questions: [
      {
        id: crypto.randomUUID(),
        orderIndex: 0,
        rawText: '',
        displayHtml: '',
        imageIds: [],
        options: labels.map((label) => ({
          id: crypto.randomUUID(),
          label,
          rawText: '',
          displayHtml: '',
          imageIds: [],
        })),
        correctOptionId: null,
        lockShuffleOptions: false,
        confidenceScore: 0,
        parseWarnings: ['Chưa có đáp án'],
      },
    ],
  }
}

function ThemeToggleButton({
  theme,
  onToggle,
}: {
  theme: Theme
  onToggle: () => void
}) {
  const nextTheme = theme === 'light' ? 'dark' : 'light'
  const Icon = theme === 'light' ? Moon : Sun

  return (
    <button
      type="button"
      onClick={onToggle}
      className="inline-flex items-center gap-2 whitespace-nowrap rounded-xl border border-line bg-surface px-3 py-2 text-sm font-medium transition hover:border-accent hover:text-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      aria-label={`Chuyển sang chế độ ${nextTheme === 'dark' ? 'tối' : 'sáng'}`}
    >
      <Icon size={16} aria-hidden="true" />
      {nextTheme === 'dark' ? 'Dark' : 'Light'}
    </button>
  )
}

function QuizDetailPanel({
  details,
  onClose,
}: {
  details: NonNullable<QuizDetails>
  onClose: () => void
}) {
  const imageUrls = useMediaUrls(details.media)
  const mediaById = useMemo(
    () => new Map(details.media.map((asset) => [asset.id, asset])),
    [details.media],
  )

  return (
    <div
      className="fixed inset-0 z-20 flex items-center justify-center bg-black/40 p-4"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <section
        aria-labelledby="detail-title"
        aria-modal="true"
        className="max-h-[85vh] w-full max-w-3xl overflow-y-auto rounded-3xl border border-line bg-surface p-6 text-ink shadow-2xl sm:p-8"
        role="dialog"
      >
        <div className="mb-6 flex items-start justify-between gap-4">
          <div>
            <p className="text-sm font-medium text-muted">Xem trước bộ đề</p>
            <h2 id="detail-title" className="mt-1 text-2xl font-semibold">
              {details.quiz.title}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng chi tiết"
            className="rounded-xl p-2 text-muted transition hover:bg-app-bg hover:text-ink"
          >
            <X size={20} aria-hidden="true" />
          </button>
        </div>

        <div className="space-y-4">
          {details.quiz.questions.map((question, index) => {
            const imageIds = Array.from(
              new Set([
                ...question.imageIds,
                ...question.options.flatMap((option) => option.imageIds),
              ]),
            ).filter((id) =>
              mediaById.get(id)?.mimeType.startsWith('image/'),
            )

            return (
              <article
                key={question.id}
                className="rounded-2xl border border-line p-4 sm:p-5"
              >
                <p className="text-xs font-semibold tracking-wide text-accent uppercase">
                  {question.originalNumber || `Câu ${index + 1}`}
                  {question.section ? ` · ${question.section}` : ''}
                </p>
                <p className="mt-2 whitespace-pre-wrap text-sm leading-6">
                  {question.rawText}
                </p>

                {imageIds.length > 0 && (
                  <div className="mt-4 flex flex-wrap gap-3">
                    {imageIds.map((id) => {
                      const asset = mediaById.get(id)
                      const src = imageUrls[id]
                      if (
                        !asset ||
                        !asset.mimeType.startsWith('image/') ||
                        !src
                      ) {
                        return null
                      }

                      return (
                        <figure
                          key={id}
                          className="rounded-xl border border-line bg-app-bg p-2"
                        >
                          <img
                            src={src}
                            alt={`Hình minh họa ${id}`}
                            className="max-h-48 max-w-full rounded-lg object-contain"
                          />
                          <figcaption className="mt-1 flex items-center gap-1 text-xs text-muted">
                            <ImageIcon size={12} aria-hidden="true" />
                            {id}
                          </figcaption>
                        </figure>
                      )
                    })}
                  </div>
                )}

                {question.options.length > 0 && (
                  <ul className="mt-4 grid gap-2 sm:grid-cols-2">
                    {question.options.map((option) => (
                      <li
                        key={option.id}
                        className="rounded-xl bg-app-bg px-3 py-2 text-sm leading-5"
                      >
                        <span className="mr-2 font-semibold text-accent">
                          {option.label}.
                        </span>
                        {option.rawText}
                      </li>
                    ))}
                  </ul>
                )}
              </article>
            )
          })}
        </div>
      </section>
    </div>
  )
}

function App() {
  const [theme, setTheme] = useState<Theme>(getInitialTheme)
  const [followsSystem, setFollowsSystem] = useState(
    () =>
      window.localStorage.getItem('kumoquiz-theme') !== 'light' &&
      window.localStorage.getItem('kumoquiz-theme') !== 'dark',
  )
  const [quizzes, setQuizzes] = useState<Quiz[]>([])
  const [details, setDetails] = useState<QuizDetails>()
  const [loading, setLoading] = useState(true)
  const [busyAction, setBusyAction] = useState<string | null>(() =>
    hasPendingStartupImport() ? 'import' : null,
  )
  const [persistStatus, setPersistStatus] = useState<PersistStatus>('checking')
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [startupNotice, setStartupNotice] = useState<string | null>(null)
  const [isSharedImport] = useState(() =>
    new URLSearchParams(window.location.search).has('import'),
  )
  const [startupImportLoading, setStartupImportLoading] =
    useState(hasPendingStartupImport)
  const [screen, setScreen] = useState<Screen>('home')
  const [reviewQuizId, setReviewQuizId] = useState<string | null>(null)
  const [configQuiz, setConfigQuiz] = useState<Quiz | null>(null)
  const [sessionMode, setSessionMode] =
    useState<QuizSessionConfig['mode']>('practice')
  const [sessionSection, setSessionSection] = useState('')
  const [sessionTimeLimit, setSessionTimeLimit] = useState('45')
  const [shuffleQuestions, setShuffleQuestions] = useState(false)
  const [shuffleOptions, setShuffleOptions] = useState(false)
  const [runningSession, setRunningSession] = useState<RunningSession | null>(
    null,
  )
  const [completedSession, setCompletedSession] =
    useState<CompletedSession | null>(null)
  const [deferredPrompt, setDeferredPrompt] =
    useState<BeforeInstallPromptEvent | null>(null)
  const startupImportTask = useRef<Promise<StartupImportResult> | null>(null)

  useEffect(() => {
    const handleBeforeInstallPrompt = (event: Event) => {
      event.preventDefault()
      setDeferredPrompt(event as BeforeInstallPromptEvent)
    }
    const handleAppInstalled = () => setDeferredPrompt(null)

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt)
    window.addEventListener('appinstalled', handleAppInstalled)
    return () => {
      window.removeEventListener(
        'beforeinstallprompt',
        handleBeforeInstallPrompt,
      )
      window.removeEventListener('appinstalled', handleAppInstalled)
    }
  }, [])

  useEffect(() => {
    const root = document.documentElement
    root.classList.toggle('dark', theme === 'dark')
    root.classList.toggle('light', theme === 'light')
    if (followsSystem) {
      window.localStorage.removeItem('kumoquiz-theme')
    } else {
      window.localStorage.setItem('kumoquiz-theme', theme)
    }

    const systemPreference = window.matchMedia('(prefers-color-scheme: dark)')
    const updateSystemTheme = (event: MediaQueryListEvent) => {
      if (followsSystem) setTheme(event.matches ? 'dark' : 'light')
    }
    systemPreference.addEventListener('change', updateSystemTheme)
    return () => systemPreference.removeEventListener('change', updateSystemTheme)
  }, [followsSystem, theme])

  useEffect(() => {
    if (!startupNotice) return
    const timeoutId = window.setTimeout(() => setStartupNotice(null), 3000)
    return () => window.clearTimeout(timeoutId)
  }, [startupNotice])

  useEffect(() => {
    let active = true

    void requestPersistentStorage()
      .then((granted) => {
        if (active) setPersistStatus(granted ? 'granted' : 'not-granted')
      })
      .catch((cause: unknown) => {
        if (!active) return
        setPersistStatus('error')
        setError(`Không thể yêu cầu lưu trữ lâu dài: ${getErrorMessage(cause)}`)
      })

    const importParam = new URLSearchParams(window.location.search).get('import')
    const hasSharedImport = importParam !== null
    if (hasSharedImport) {
      window.history.replaceState({}, '', window.location.pathname)
    }

    if (!startupImportTask.current) {
      startupImportTask.current = loadStartupQuizzes(
        hasSharedImport,
        importParam ?? '',
      )
    }
    void startupImportTask.current
      .then(async (result) => {
        if (!active) return
        setQuizzes(result.quizzes)
        if (result.importedQuizId) {
          setDetails(undefined)
          setReviewQuizId(null)
          const activeQuiz = await getQuizById(result.importedQuizId)
          if (!activeQuiz) {
            throw new Error('Bộ đề vừa nhập không còn tồn tại trong IndexedDB.')
          }
          if (!active) return
          beginPreparedSession(activeQuiz.quiz, activeQuiz.media, {
            mode: 'exam',
            shuffleQuestions: false,
            shuffleOptions: false,
            timeLimitMinutes: 45,
          })
          setStartupNotice(result.sharedImportNotice)
        }
        if (result.importedCount > 0) {
          setNotice('Đã nhập thành công bộ đề!')
        }
        if (result.failures.length > 0) setError(result.failures.join(' '))
      })
      .catch((cause: unknown) => {
        if (active) {
          setError(`Không thể khởi chạy nhập bộ đề: ${getErrorMessage(cause)}`)
        }
      })
      .finally(() => {
        if (active) {
          setStartupImportLoading(false)
          setBusyAction(null)
          setLoading(false)
        }
      })

    return () => {
      active = false
    }
  }, [])

  const isBusy = busyAction !== null
  const sections = useMemo(
    () =>
      configQuiz
        ? Array.from(
            new Set(
              configQuiz.questions
                .map((question) => question.section?.trim())
                .filter((section): section is string => Boolean(section)),
            ),
          )
        : [],
    [configQuiz],
  )

  async function refreshQuizzes(): Promise<void> {
    setQuizzes(await getAllQuizzes())
  }

  async function handleQuizImported(quizId: string): Promise<void> {
    setError(null)
    setNotice(null)
    try {
      await refreshQuizzes()
      setDetails(undefined)
      setReviewQuizId(quizId)
      setScreen('review')
    } catch (cause) {
      setError(
        `Đề đã được lưu nhưng không thể tải lại thư viện: ${getErrorMessage(cause)}`,
      )
    }
  }

  async function runAction(
    actionId: string,
    action: () => Promise<void>,
  ): Promise<void> {
    if (isBusy) return
    setBusyAction(actionId)
    setError(null)
    setNotice(null)
    try {
      await action()
    } catch (cause) {
      setError(getErrorMessage(cause))
    } finally {
      setBusyAction(null)
    }
  }

  function beginPreparedSession(
    sourceQuiz: Quiz,
    mediaAssets: MediaAsset[],
    config: QuizSessionConfig,
    questionsToPrepare: Question[] = sourceQuiz.questions,
  ): void {
    const sessionQuestions = prepareSessionQuestions(questionsToPrepare, config)
    if (sessionQuestions.length === 0) {
      throw new Error('Không có câu hỏi nào phù hợp với cấu hình phiên làm bài.')
    }

    setRunningSession({
      sourceQuiz,
      playerQuiz: { ...sourceQuiz, questions: sessionQuestions },
      mediaAssets,
      playerConfig: {
        ...config,
        shuffleQuestions: false,
        shuffleOptions: false,
        filterSection: undefined,
        onlyQuestionIds: undefined,
      },
      sourceConfig: config,
    })
    setCompletedSession(null)
    setConfigQuiz(null)
    setScreen('playing')
  }

  function openSessionConfig(quiz: Quiz): void {
    setDetails(undefined)
    setError(null)
    setNotice(null)
    setSessionMode('practice')
    setSessionSection('')
    setSessionTimeLimit('45')
    setShuffleQuestions(false)
    setShuffleOptions(false)
    setConfigQuiz(quiz)
  }

  function openQuizReview(quizId: string): void {
    setDetails(undefined)
    setError(null)
    setNotice(null)
    setReviewQuizId(quizId)
    setScreen('review')
  }

  async function handleCreateBlankQuiz(): Promise<void> {
    await runAction('create-blank', async () => {
      const quiz = createBlankQuiz()
      await saveQuizWithMedia(quiz, [])
      await refreshQuizzes()
      setDetails(undefined)
      setReviewQuizId(quiz.id)
      setScreen('review')
    })
  }

  async function handleReviewBack(): Promise<void> {
    await runAction('refresh-quizzes', async () => {
      await refreshQuizzes()
      setReviewQuizId(null)
      setScreen('home')
    })
  }

  async function handleReviewStart(quizId: string): Promise<void> {
    await runAction(`review-start-${quizId}`, async () => {
      const result = await getQuizById(quizId)
      if (!result) throw new Error('Bộ đề không còn tồn tại trong IndexedDB.')
      setReviewQuizId(null)
      setScreen('home')
      openSessionConfig(result.quiz)
    })
  }

  async function handleStartSession(): Promise<void> {
    if (!configQuiz) return

    const requestedQuiz = configQuiz
    await runAction(`start-${requestedQuiz.id}`, async () => {
      let timeLimitMinutes: number | undefined
      if (sessionMode === 'exam' && sessionTimeLimit.trim() !== '') {
        timeLimitMinutes = Number(sessionTimeLimit)
        if (!Number.isFinite(timeLimitMinutes) || timeLimitMinutes <= 0) {
          throw new Error('Thời gian làm bài phải lớn hơn 0 phút.')
        }
      }

      const result = await getQuizById(requestedQuiz.id)
      if (!result) throw new Error('Bộ đề không còn tồn tại trong IndexedDB.')

      const config: QuizSessionConfig = {
        mode: sessionMode,
        shuffleQuestions,
        shuffleOptions,
        ...(sessionSection ? { filterSection: sessionSection } : {}),
        ...(timeLimitMinutes === undefined ? {} : { timeLimitMinutes }),
      }
      beginPreparedSession(result.quiz, result.media, config)
    })
  }

  function handlePlayerFinish(
    attempt: QuizAttempt,
    sessionQuestions: Question[],
  ): void {
    if (!runningSession) return
    setCompletedSession({
      quiz: runningSession.sourceQuiz,
      mediaAssets: runningSession.mediaAssets,
      attempt,
      sessionQuestions,
      sourceConfig: runningSession.sourceConfig,
    })
    setRunningSession(null)
    setScreen('result')
  }

  async function handleRetryWrong(questionIds: string[]): Promise<void> {
    if (!completedSession) return
    const completed = completedSession
    await runAction('retry-wrong', async () => {
      const requestedIds = new Set(questionIds)
      const questionsToRetry = completed.sessionQuestions.filter((question) =>
        requestedIds.has(question.id),
      )
      beginPreparedSession(
        completed.quiz,
        completed.mediaAssets,
        {
          mode: 'practice',
          shuffleQuestions: false,
          shuffleOptions: false,
          onlyQuestionIds: questionIds,
        },
        questionsToRetry,
      )
    })
  }

  async function handleRetryAll(): Promise<void> {
    if (!completedSession) return
    const completed = completedSession
    await runAction('retry-all', async () => {
      beginPreparedSession(completed.quiz, completed.mediaAssets, {
        ...completed.sourceConfig,
        mode: 'practice',
        filterSection: undefined,
        onlyQuestionIds: undefined,
        timeLimitMinutes: undefined,
      })
    })
  }

  async function handleSeedQuiz(): Promise<void> {
    const sampleImage: MediaAsset = {
      id: 'mock-geometry-triangle',
      quizId: MOCK_QUIZ.id,
      blob: new Blob(
        [
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180"><rect width="320" height="180" rx="16" fill="#f7f6f2"/><path d="M75 145 160 30l85 115Z" fill="none" stroke="#0f766e" stroke-width="5"/><text x="146" y="165" fill="#27272a" font-size="16">Tam giác</text></svg>',
        ],
        { type: 'image/svg+xml' },
      ),
      mimeType: 'image/svg+xml',
      width: 320,
      height: 180,
    }

    await runAction('seed', async () => {
      await saveQuizWithMedia(MOCK_QUIZ, [sampleImage])
      await refreshQuizzes()
      setNotice('Đã lưu bộ đề mẫu và ảnh minh họa vào IndexedDB.')
    })
  }

  async function handleImport(file: File): Promise<void> {
    await runAction('import', async () => {
      const importedQuiz = await importQuizFromZip(file)
      await refreshQuizzes()
      setNotice(`Đã nhập bộ đề “${importedQuiz.title}”.`)
    })
  }

  async function handleFileChange(
    event: React.ChangeEvent<HTMLInputElement>,
  ): Promise<void> {
    const input = event.currentTarget
    const file = input.files?.[0]
    if (!file) return

    await handleImport(file)
    input.value = ''
  }

  async function handleExport(quiz: Quiz): Promise<void> {
    await runAction(`export-${quiz.id}`, async () => {
      await exportQuizToZip(quiz.id)
      setNotice(`Đã xuất “${quiz.title}” thành file ZIP.`)
    })
  }

  async function handleDelete(quiz: Quiz): Promise<void> {
    await runAction(`delete-${quiz.id}`, async () => {
      await deleteQuizCascade(quiz.id)
      if (details?.quiz.id === quiz.id) setDetails(undefined)
      await refreshQuizzes()
      setNotice(`Đã xóa “${quiz.title}” cùng ảnh và lịch sử làm bài.`)
    })
  }

  async function handleShowDetails(quiz: Quiz): Promise<void> {
    if (details?.quiz.id === quiz.id) {
      setDetails(undefined)
      return
    }

    await runAction(`details-${quiz.id}`, async () => {
      const result = await getQuizById(quiz.id)
      if (!result) throw new Error('Bộ đề không còn tồn tại trong IndexedDB.')
      setDetails(result)
    })
  }

  const persistLabel = {
    checking: 'Đang kiểm tra lưu trữ',
    granted: 'Lưu trữ được bảo vệ',
    'not-granted': 'Lưu trữ theo mặc định trình duyệt',
    error: 'Không thể xác nhận lưu trữ',
  }[persistStatus]

  function toggleTheme(): void {
    setFollowsSystem(false)
    setTheme((currentTheme) => (currentTheme === 'light' ? 'dark' : 'light'))
  }

  async function installApp(): Promise<void> {
    if (!deferredPrompt) return

    try {
      await deferredPrompt.prompt()
      await deferredPrompt.userChoice
    } catch (cause) {
      setError(`Không thể mở hộp thoại cài đặt: ${getErrorMessage(cause)}`)
    } finally {
      setDeferredPrompt(null)
    }
  }

  if (screen === 'review' && reviewQuizId) {
    return (
      <div className="min-h-screen bg-app-bg">
        <div className="mx-auto flex max-w-5xl justify-end px-4 pt-4 sm:px-6 sm:pt-6">
          <ThemeToggleButton theme={theme} onToggle={toggleTheme} />
        </div>
        <Suspense
          fallback={
            <p className="mx-auto mt-8 max-w-5xl px-4 text-sm text-muted">
              Đang mở màn hình kiểm duyệt...
            </p>
          }
        >
          {startupNotice && (
            <p
              className="mx-auto mt-4 max-w-5xl rounded-2xl border border-accent/30 bg-accent/10 px-4 py-3 text-sm text-ink"
              role="status"
            >
              {startupNotice}
            </p>
          )}
          <QuizReviewPage
            key={reviewQuizId}
            quizId={reviewQuizId}
            onBackToHome={() => void handleReviewBack()}
            onStartQuiz={(quizId) => void handleReviewStart(quizId)}
          />
        </Suspense>
      </div>
    )
  }

  if (screen === 'playing' && runningSession) {
    return (
      <div className="min-h-screen bg-app-bg">
        <div className="mx-auto flex max-w-[90rem] justify-end px-4 pt-4 sm:px-6 lg:px-8">
          <ThemeToggleButton theme={theme} onToggle={toggleTheme} />
        </div>
        {error && (
          <p
            className="mx-auto mt-3 max-w-3xl rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200"
            role="alert"
          >
            {error}
          </p>
        )}
        {startupNotice && (
          <p
            className="mx-auto mt-3 max-w-3xl rounded-2xl border border-accent/30 bg-accent/10 px-4 py-3 text-sm text-ink"
            role="status"
          >
            {startupNotice}
          </p>
        )}
        <QuizPlayerPage
          quiz={runningSession.playerQuiz}
          mediaAssets={runningSession.mediaAssets}
          config={runningSession.playerConfig}
          onFinish={handlePlayerFinish}
          onExit={() => {
            setRunningSession(null)
            setCompletedSession(null)
            setReviewQuizId(null)
            setScreen('home')
          }}
        />
      </div>
    )
  }

  if (screen === 'result' && completedSession) {
    return (
      <div className="min-h-screen bg-app-bg">
        <div className="mx-auto flex max-w-5xl justify-end px-4 pt-4 sm:px-6 sm:pt-6">
          <ThemeToggleButton theme={theme} onToggle={toggleTheme} />
        </div>
        {error && (
          <p
            className="mx-auto mt-3 max-w-5xl rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200"
            role="alert"
          >
            {error}
          </p>
        )}
        <QuizResultPage
          quiz={completedSession.quiz}
          mediaAssets={completedSession.mediaAssets}
          attempt={completedSession.attempt}
          sessionQuestions={completedSession.sessionQuestions}
          onRetryWrong={(questionIds) => void handleRetryWrong(questionIds)}
          onRetryAll={() => void handleRetryAll()}
          onBackToHome={() => {
            setCompletedSession(null)
            setReviewQuizId(null)
            setScreen('home')
          }}
        />
      </div>
    )
  }

  return (
    <main className="min-h-screen bg-app-bg px-4 py-8 text-ink transition-colors duration-300 sm:px-6 sm:py-12">
      <div className="mx-auto max-w-5xl">
        {startupImportLoading && (
          <div
            className="mb-6 flex items-center gap-3 rounded-2xl border border-accent/40 bg-accent/10 px-4 py-4 font-semibold text-ink shadow-sm"
            role="status"
          >
            <LoaderCircle className="shrink-0 animate-spin text-accent" size={20} />
            {isSharedImport
              ? 'Đang tải bộ đề được chia sẻ...'
              : 'Đang tải bộ đề công khai...'}
          </div>
        )}
        <header className="mb-8 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="flex size-11 items-center justify-center rounded-2xl bg-accent/10 text-accent">
              <BookOpen size={22} aria-hidden="true" />
            </div>
            <div>
              <p className="text-sm font-semibold tracking-wide text-accent">
                KumoQuiz
              </p>
              <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">
                Thư viện đề
              </h1>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {deferredPrompt && (
              <button
                type="button"
                onClick={() => void installApp()}
                className="inline-flex items-center gap-2 whitespace-nowrap rounded-xl border border-accent/30 bg-accent/10 px-3 py-2 text-sm font-medium text-accent transition hover:border-accent/50 hover:bg-accent/15"
              >
                <Download size={15} aria-hidden="true" />
                Cài đặt ra Desktop
              </button>
            )}
            <span className="hidden items-center gap-2 rounded-full border border-line bg-surface px-3 py-2 text-xs text-muted sm:inline-flex">
              <Database size={14} aria-hidden="true" />
              {persistLabel}
            </span>
            <ThemeToggleButton theme={theme} onToggle={toggleTheme} />
          </div>
        </header>

        <div className="mb-6">
          <Suspense
            fallback={
              <div className="flex min-h-64 items-center justify-center rounded-3xl border-2 border-dashed border-line bg-surface text-sm text-muted">
                Đang tải vùng nhập file...
              </div>
            }
          >
            <FileDropzone
              onQuizImported={(quizId) => void handleQuizImported(quizId)}
            />
          </Suspense>
        </div>

        <section className="mb-6 rounded-3xl border border-line bg-surface p-5 shadow-sm sm:p-6">
          <div className="flex flex-col justify-between gap-4 xl:flex-row xl:items-center">
            <div>
              <h2 className="text-lg font-semibold">Bộ đề trên thiết bị</h2>
              <p className="mt-1 text-sm text-muted">
                Dữ liệu được lưu cục bộ trong IndexedDB của trình duyệt.
              </p>
              <p className="mt-2 flex items-center gap-2 text-xs text-muted sm:hidden">
                <Database size={14} aria-hidden="true" />
                {persistLabel}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void handleSeedQuiz()}
                disabled={isBusy}
                className="inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-xl bg-accent px-4 py-2.5 text-sm font-semibold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {busyAction === 'seed' ? (
                  <LoaderCircle className="animate-spin" size={16} />
                ) : (
                  <BookOpen size={16} aria-hidden="true" />
                )}
                Nạp bộ đề mẫu (MOCK_QUIZ)
              </button>
              <label className="inline-flex cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-xl border border-line px-4 py-2.5 text-sm font-medium transition hover:border-accent hover:text-accent has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60">
                {busyAction === 'import' ? (
                  <LoaderCircle className="animate-spin" size={16} />
                ) : (
                  <FileUp size={16} aria-hidden="true" />
                )}
                Nhập từ file .ZIP
                <input
                  type="file"
                  accept=".zip"
                  disabled={isBusy}
                  onChange={(event) => void handleFileChange(event)}
                  className="sr-only"
                />
              </label>
              <button
                type="button"
                onClick={() => void handleCreateBlankQuiz()}
                disabled={isBusy}
                className="inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-xl border border-line px-4 py-2.5 text-sm font-medium transition hover:border-accent hover:text-accent disabled:cursor-not-allowed disabled:opacity-60"
              >
                {busyAction === 'create-blank' ? (
                  <LoaderCircle className="animate-spin" size={16} />
                ) : (
                  <Plus size={16} aria-hidden="true" />
                )}
                + Tạo đề trống
              </button>
            </div>
          </div>
        </section>

        {error && (
          <div
            className="mb-4 rounded-2xl border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200"
            role="alert"
          >
            {error}
          </div>
        )}
        {notice && (
          <div
            className="mb-4 rounded-2xl border border-accent/30 bg-accent/10 px-4 py-3 text-sm text-ink"
            role="status"
          >
            {notice}
          </div>
        )}

        <section aria-label="Danh sách bộ đề" className="space-y-3">
          {loading ? (
            <div className="flex items-center justify-center gap-2 rounded-3xl border border-line bg-surface p-10 text-sm text-muted">
              <LoaderCircle className="animate-spin" size={18} />
              Đang tải dữ liệu...
            </div>
          ) : quizzes.length === 0 ? (
            <div className="rounded-3xl border border-dashed border-line bg-surface/70 px-5 py-12 text-center">
              <BookOpen className="mx-auto text-muted" size={28} aria-hidden="true" />
              <h2 className="mt-3 font-semibold">Chưa có bộ đề nào</h2>
              <p className="mt-1 text-sm text-muted">
                Nạp bộ đề mẫu hoặc nhập một bản sao lưu ZIP để bắt đầu.
              </p>
            </div>
          ) : (
            quizzes.map((quiz) => {
              const unansweredCount = quiz.questions.filter(
                (question) => question.correctOptionId === null,
              ).length

              return (
                <article
                  key={quiz.id}
                  className="flex flex-col justify-between gap-4 rounded-3xl border border-line bg-surface p-5 shadow-sm xl:flex-row xl:items-center xl:p-6"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="truncate text-base font-semibold sm:text-lg">
                        {quiz.title}
                      </h2>
                      {unansweredCount > 0 && (
                        <span className="whitespace-nowrap rounded-full bg-amber-100 px-2.5 py-1 text-xs font-medium text-amber-800 dark:bg-amber-950/60 dark:text-amber-200">
                          Thiếu {unansweredCount} đáp án
                        </span>
                      )}
                    </div>
                    <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted">
                      {quiz.questions.length} câu hỏi
                      <span aria-hidden="true">
                        ·
                      </span>
                      Cập nhật {formatUpdatedAt(quiz.updatedAt)}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => openSessionConfig(quiz)}
                    disabled={isBusy}
                    className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-xl bg-accent px-3 py-2 text-sm font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
                  >
                    <Play size={15} aria-hidden="true" />
                    Làm bài
                  </button>
                  <button
                    type="button"
                    onClick={() => openQuizReview(quiz.id)}
                    disabled={isBusy}
                    className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-xl border border-line px-3 py-2 text-sm font-medium transition hover:border-accent hover:text-accent disabled:opacity-50"
                  >
                    <Check size={15} aria-hidden="true" />
                    Kiểm duyệt / Gán đáp án
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleExport(quiz)}
                    disabled={isBusy}
                    className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-xl border border-line px-3 py-2 text-sm font-medium transition hover:border-accent hover:text-accent disabled:opacity-50"
                  >
                    {busyAction === `export-${quiz.id}` ? (
                      <LoaderCircle className="animate-spin" size={15} />
                    ) : (
                      <Download size={15} aria-hidden="true" />
                    )}
                    Xuất .ZIP
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleShowDetails(quiz)}
                    disabled={isBusy}
                    className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-xl border border-line px-3 py-2 text-sm font-medium transition hover:border-accent hover:text-accent disabled:opacity-50"
                  >
                    {busyAction === `details-${quiz.id}` ? (
                      <LoaderCircle className="animate-spin" size={15} />
                    ) : (
                      <Eye size={15} aria-hidden="true" />
                    )}
                    {details?.quiz.id === quiz.id ? 'Đóng chi tiết' : 'Xem chi tiết'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDelete(quiz)}
                    disabled={isBusy}
                    className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-xl border border-line px-3 py-2 text-sm font-medium text-red-700 transition hover:border-red-300 hover:bg-red-50 disabled:opacity-50 dark:text-red-300 dark:hover:bg-red-950/30"
                  >
                    {busyAction === `delete-${quiz.id}` ? (
                      <LoaderCircle className="animate-spin" size={15} />
                    ) : (
                      <Trash2 size={15} aria-hidden="true" />
                    )}
                    Xóa
                  </button>
                  </div>
                </article>
              )
            })
          )}
        </section>
      </div>

      {details && (
        <QuizDetailPanel details={details} onClose={() => setDetails(undefined)} />
      )}

      {configQuiz && (
        <div
          className="fixed inset-0 z-30 flex items-center justify-center bg-black/40 p-4"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !isBusy) {
              setConfigQuiz(null)
            }
          }}
        >
          <section
            aria-labelledby="session-config-title"
            aria-modal="true"
            className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-3xl border border-line bg-surface p-6 text-ink shadow-2xl sm:p-8"
            role="dialog"
          >
            <div className="mb-6 flex items-start justify-between gap-4">
              <div>
                <p className="text-sm font-medium text-muted">Chuẩn bị phiên</p>
                <h2
                  id="session-config-title"
                  className="mt-1 text-xl font-semibold"
                >
                  {configQuiz.title}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setConfigQuiz(null)}
                disabled={isBusy}
                aria-label="Đóng cấu hình phiên"
                className="rounded-xl p-2 text-muted transition hover:bg-app-bg hover:text-ink disabled:opacity-50"
              >
                <X size={20} aria-hidden="true" />
              </button>
            </div>

            <div className="space-y-5">
              <fieldset>
                <legend className="mb-2 text-sm font-semibold">Chế độ làm bài</legend>
                <div className="grid gap-2 sm:grid-cols-2">
                  <label
                    className={`flex cursor-pointer items-start gap-3 rounded-2xl border p-4 transition ${
                      sessionMode === 'practice'
                        ? 'border-accent bg-accent/5'
                        : 'border-line hover:border-accent/50'
                    }`}
                  >
                    <input
                      type="radio"
                      name="quiz-mode"
                      value="practice"
                      checked={sessionMode === 'practice'}
                      onChange={() => setSessionMode('practice')}
                      className="mt-1 accent-[var(--accent)]"
                    />
                    <span>
                      <span className="block text-sm font-medium">
                        Luyện tập (Xem đáp án ngay)
                      </span>
                      <span className="mt-1 block text-xs text-muted">
                        Nhận phản hồi ngay sau mỗi lựa chọn.
                      </span>
                    </span>
                  </label>
                  <label
                    className={`flex cursor-pointer items-start gap-3 rounded-2xl border p-4 transition ${
                      sessionMode === 'exam'
                        ? 'border-accent bg-accent/5'
                        : 'border-line hover:border-accent/50'
                    }`}
                  >
                    <input
                      type="radio"
                      name="quiz-mode"
                      value="exam"
                      checked={sessionMode === 'exam'}
                      onChange={() => setSessionMode('exam')}
                      className="mt-1 accent-[var(--accent)]"
                    />
                    <span>
                      <span className="block text-sm font-medium">
                        Thi thử (Tính giờ, nộp mới chấm)
                      </span>
                      <span className="mt-1 block text-xs text-muted">
                        Có thể đổi lựa chọn trước khi nộp bài.
                      </span>
                    </span>
                  </label>
                </div>
              </fieldset>

              {sessionMode === 'exam' && (
                <label className="block">
                  <span className="mb-2 flex items-center gap-2 text-sm font-semibold">
                    <Clock3 size={16} aria-hidden="true" />
                    Thời gian làm bài (phút)
                  </span>
                  <input
                    type="number"
                    min="1"
                    step="1"
                    value={sessionTimeLimit}
                    onChange={(event) => setSessionTimeLimit(event.target.value)}
                    placeholder="Để trống nếu không giới hạn"
                    className="w-full rounded-xl border border-line bg-app-bg px-3 py-2.5 text-sm outline-none transition focus:border-accent focus:ring-2 focus:ring-accent/20"
                  />
                  <span className="mt-1 block text-xs text-muted">
                    Để trống nếu không giới hạn thời gian.
                  </span>
                </label>
              )}

              <label className="block">
                <span className="mb-2 block text-sm font-semibold">
                  Phạm vi câu hỏi
                </span>
                <select
                  value={sessionSection}
                  onChange={(event) => setSessionSection(event.target.value)}
                  className="w-full rounded-xl border border-line bg-app-bg px-3 py-2.5 text-sm outline-none transition focus:border-accent focus:ring-2 focus:ring-accent/20"
                >
                  <option value="">Toàn bộ đề</option>
                  {sections.map((section) => (
                    <option key={section} value={section}>
                      {section}
                    </option>
                  ))}
                </select>
              </label>

              <fieldset className="space-y-3">
                <legend className="mb-2 text-sm font-semibold">
                  Tùy chọn xáo trộn
                </legend>
                <label className="flex cursor-pointer items-center gap-3 text-sm">
                  <input
                    type="checkbox"
                    checked={shuffleQuestions}
                    onChange={(event) =>
                      setShuffleQuestions(event.target.checked)
                    }
                    className="size-4 accent-[var(--accent)]"
                  />
                  <Shuffle size={16} className="text-muted" aria-hidden="true" />
                  Đảo thứ tự câu hỏi
                </label>
                <label className="flex cursor-pointer items-center gap-3 text-sm">
                  <input
                    type="checkbox"
                    checked={shuffleOptions}
                    onChange={(event) => setShuffleOptions(event.target.checked)}
                    className="size-4 accent-[var(--accent)]"
                  />
                  <Shuffle size={16} className="text-muted" aria-hidden="true" />
                  Đảo thứ tự đáp án
                </label>
              </fieldset>
            </div>

            {error && (
              <p
                className="mt-5 rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200"
                role="alert"
              >
                {error}
              </p>
            )}

            <div className="mt-7 flex justify-end gap-2 border-t border-line pt-5">
              <button
                type="button"
                onClick={() => setConfigQuiz(null)}
                disabled={isBusy}
                className="rounded-xl border border-line px-4 py-2.5 text-sm font-medium transition hover:border-accent disabled:opacity-50"
              >
                Hủy
              </button>
              <button
                type="button"
                onClick={() => void handleStartSession()}
                disabled={isBusy}
                className="inline-flex items-center gap-2 rounded-xl bg-accent px-4 py-2.5 text-sm font-semibold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {busyAction?.startsWith('start-') ? (
                  <LoaderCircle className="animate-spin" size={16} />
                ) : (
                  <Play size={16} aria-hidden="true" />
                )}
                Bắt đầu làm bài
              </button>
            </div>
          </section>
        </div>
      )}
    </main>
  )
}

export default App
