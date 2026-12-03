import { db } from './kumoDb'
import type { MediaAsset, Quiz, QuizAttempt } from '../types/quiz'

export async function saveQuizWithMedia(
  quiz: Quiz,
  mediaList?: MediaAsset[],
): Promise<void> {
  if (mediaList?.some((asset) => asset.quizId !== quiz.id)) {
    throw new Error('All media assets must belong to the quiz being saved.')
  }

  const savedQuiz: Quiz = { ...quiz, updatedAt: Date.now() }

  await db.transaction('rw', db.quizzes, db.mediaAssets, async () => {
    await db.quizzes.put(savedQuiz)

    if (mediaList !== undefined) {
      await db.mediaAssets.where('quizId').equals(quiz.id).delete()
      if (mediaList.length > 0) {
        await db.mediaAssets.bulkPut(mediaList)
      }
    }
  })
}

export async function getAllQuizzes(): Promise<Quiz[]> {
  return db.quizzes.orderBy('updatedAt').reverse().toArray()
}

export async function getQuizById(
  id: string,
): Promise<{ quiz: Quiz; media: MediaAsset[] } | undefined> {
  return db.transaction('r', db.quizzes, db.mediaAssets, async () => {
    const quiz = await db.quizzes.get(id)
    if (!quiz) return undefined

    const media = await db.mediaAssets.where('quizId').equals(id).toArray()
    return { quiz, media }
  })
}

export async function deleteQuizCascade(quizId: string): Promise<void> {
  await db.transaction(
    'rw',
    db.quizzes,
    db.mediaAssets,
    db.attempts,
    async () => {
      await db.quizzes.delete(quizId)
      await db.mediaAssets.where('quizId').equals(quizId).delete()
      await db.attempts.where('quizId').equals(quizId).delete()
    },
  )
}

export async function saveMediaAsset(asset: MediaAsset): Promise<void> {
  await db.mediaAssets.put(asset)
}

export async function deleteMediaAsset(assetId: string): Promise<void> {
  await db.mediaAssets.delete(assetId)
}

export async function saveAttempt(attempt: QuizAttempt): Promise<void> {
  await db.attempts.put(attempt)
}

export async function getAttemptsByQuizId(
  quizId: string,
): Promise<QuizAttempt[]> {
  const attempts = await db.attempts
    .where('quizId')
    .equals(quizId)
    .sortBy('startedAt')
  return attempts.reverse()
}
