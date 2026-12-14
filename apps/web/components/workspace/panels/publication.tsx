'use client'

import { useState, useRef, useEffect } from 'react'
import { Button } from '@/components/ui/button'
import type { DiffFileMeta } from '@/lib/types'

type Review = {
  fullName: string
  destination: string
  base: string
  baseCommit: string
  reviewDigest: string
  files: { path: string; patch: string }[]
  intent: { state: string; prNumber: number | null } | null
}

export function Publication({ sessionId, files }: { sessionId: string; files: DiffFileMeta[] }) {
  const url = '/api/sessions/' + encodeURIComponent(sessionId) + '/publish'
  const dialog = useRef<HTMLDialogElement>(null)
  const [review, setReview] = useState<Review>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  useEffect(() => {
    setReview(undefined)
    dialog.current?.close()
    setMessage('')
  }, [files])
  async function load() {
    setBusy(true)
    try {
      const res = await fetch(url, { cache: 'no-store' })
      if (!res.ok) {
        setMessage('Review requires a saved documentation checkpoint on an enabled repository.')
        return
      }
      setMessage('')
      setReview(await res.json())
      dialog.current?.showModal()
    } catch {
      setMessage('Review unavailable. Try again.')
    } finally {
      setBusy(false)
    }
  }
  async function approve() {
    if (!review) return
    setBusy(true)
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reviewDigest: review.reviewDigest }),
      })
      setMessage(
        res.ok
          ? 'Approval recorded. Reopen review to check publication.'
          : 'Approval declined. Review the latest checkpoint.',
      )
    } catch {
      setMessage('Approval status unknown. Reopen review to check.')
    } finally {
      dialog.current?.close()
      setBusy(false)
      setReview(undefined)
    }
  }
  return (
    <div className="px-3 pb-2 text-xs">
      <Button size="sm" variant="outline" disabled={busy} onClick={load}>
        Review draft PR
      </Button>
      <p role="status">{message}</p>
      <dialog
        ref={dialog}
        aria-label="Review draft PR"
        className="m-auto max-h-[85vh] w-[min(90vw,56rem)] rounded-xl border bg-background p-5 text-foreground backdrop:bg-black/50"
      >
        {review && (
          <>
            <h2 className="mb-2 text-base font-semibold">{review.fullName} · Draft pull request</h2>
            <p className="break-all">
              {review.destination} → {review.base} at {review.baseCommit}
            </p>
            <div className="my-4 max-h-[50vh] overflow-auto border-y">
              {review.files.map((file) => (
                <pre key={file.path} className="p-3 font-mono">
                  {file.patch}
                </pre>
              ))}
            </div>
            <div className="flex items-center justify-between gap-3">
              <Button variant="outline" onClick={() => dialog.current?.close()}>
                Close
              </Button>
              {review.intent ? (
                review.intent.prNumber ? (
                  <a
                    className="underline"
                    href={
                      'https://github.com/' + review.fullName + '/pull/' + review.intent.prNumber
                    }
                  >
                    Draft PR #{review.intent.prNumber}
                  </a>
                ) : (
                  <span>Publication status · {review.intent.state}</span>
                )
              ) : (
                <Button disabled={busy} onClick={approve}>
                  Approve and create draft PR
                </Button>
              )}
            </div>
          </>
        )}
      </dialog>
    </div>
  )
}
