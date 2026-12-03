export interface MediaAsset {
  id: string
  quizId: string
  /** Ảnh gốc được lưu dưới dạng Blob trong IndexedDB. */
  blob: Blob
  mimeType: string
  width?: number
  height?: number
}

export interface Option {
  id: string
  label: string
  /** Văn bản nguyên gốc từ file, không chỉnh sửa. */
  rawText: string
  /** Nội dung dùng để hiển thị, có thể chứa MathML. */
  displayHtml: string
  imageIds: string[]
  /** Đáp án parser tự nhận diện qua định dạng như in đậm hoặc màu đỏ. */
  isAutoDetectedCorrect?: boolean
}

export interface Question {
  id: string
  orderIndex: number
  /** Số câu giữ nguyên như trong file; có thể trùng hoặc không có. */
  originalNumber?: string
  section?: string
  /** Văn bản câu hỏi nguyên gốc từ file. */
  rawText: string
  /** Nội dung dùng để hiển thị, có thể chứa MathML. */
  displayHtml: string
  imageIds: string[]
  options: Option[]
  /** null khi câu hỏi chưa được gán đáp án đúng. */
  correctOptionId: string | null
  lockShuffleOptions: boolean
  /** Độ tin cậy phân tích, trong khoảng 0–100. */
  confidenceScore: number
  parseWarnings: string[]
}

export interface Quiz {
  id: string
  title: string
  sourceFileName: string
  sourceFileType: 'pdf' | 'docx' | 'manual'
  createdAt: number
  updatedAt: number
  questions: Question[]
  /** Các đoạn chưa phân tích được, giữ lại để tránh mất nội dung. */
  unparsedBlocks: string[]
}

export interface QuizAttempt {
  id: string
  quizId: string
  mode: 'practice' | 'exam'
  startedAt: number
  finishedAt?: number
  /** Map questionId sang optionId đã chọn. */
  answers: Record<string, string>
  flaggedQuestionIds: string[]
  score?: number
}
