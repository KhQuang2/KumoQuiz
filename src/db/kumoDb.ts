import Dexie, { type Table } from 'dexie'
import type { MediaAsset, Quiz, QuizAttempt } from '../types/quiz'

class KumoDb extends Dexie {
  quizzes!: Table<Quiz, string>
  mediaAssets!: Table<MediaAsset, string>
  attempts!: Table<QuizAttempt, string>

  constructor() {
    super('KumoQuiz')

    this.version(1).stores({
      quizzes: 'id, updatedAt, title',
      mediaAssets: 'id, quizId',
      attempts: 'id, quizId, startedAt',
    })
  }
}

export const db = new KumoDb()

export async function requestPersistentStorage(): Promise<boolean> {
  if (typeof navigator === 'undefined') return false
  return (await navigator.storage?.persist?.()) ?? false
}
