import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { MediaAsset } from '../types/quiz'

export function useMediaUrls(
  mediaAssets: MediaAsset[] | Record<string, MediaAsset>,
): Record<string, string> {
  const cache = useRef(new Map<string, string>())
  const [urls, setUrls] = useState<Record<string, string>>({})
  const assets = useMemo(
    () =>
      Array.isArray(mediaAssets) ? mediaAssets : Object.values(mediaAssets),
    [mediaAssets],
  )

  useLayoutEffect(() => {
    const imageIds = new Set(
      assets
        .filter((asset) => asset.mimeType.startsWith('image/'))
        .map((asset) => asset.id),
    )

    for (const [assetId, url] of cache.current) {
      if (!imageIds.has(assetId)) {
        URL.revokeObjectURL(url)
        cache.current.delete(assetId)
      }
    }

    for (const asset of assets) {
      if (
        asset.mimeType.startsWith('image/') &&
        !cache.current.has(asset.id)
      ) {
        cache.current.set(asset.id, URL.createObjectURL(asset.blob))
      }
    }

    const nextUrls = Object.fromEntries(cache.current)
    setUrls((currentUrls) => {
      const currentIds = Object.keys(currentUrls)
      const nextIds = Object.keys(nextUrls)
      if (
        currentIds.length === nextIds.length &&
        nextIds.every((assetId) => currentUrls[assetId] === nextUrls[assetId])
      ) {
        return currentUrls
      }
      return nextUrls
    })
  }, [assets])

  useLayoutEffect(
    () => () => {
      for (const url of cache.current.values()) {
        URL.revokeObjectURL(url)
      }
      cache.current.clear()
    },
    [],
  )

  return urls
}
