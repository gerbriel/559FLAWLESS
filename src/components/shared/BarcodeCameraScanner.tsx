'use client'

import * as React from 'react'
import { X, Camera } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Field, Input } from '@/components/ui/field'
import { isValidGtin, normalizeBarcode, notProductBarcodeMessage, readBarcode } from '@/types/barcode'

/**
 * Reading a barcode with the camera.
 *
 * The secondary path, deliberately. A handheld scanner is faster, more
 * accurate and does not need the studio to hold a phone at the right distance
 * while a client waits — so this is for the case where there is no scanner to
 * hand: counting stock on the shelf, or checking a bottle in the treatment
 * room.
 *
 * The browser's own `BarcodeDetector` is used where it exists (Chrome and Edge
 * on desktop and Android). Safari, including every browser on an iPhone, and
 * Firefox have not shipped it, and the studio's phones are iPhones. There the
 * same API comes from `barcode-detector`, a drop-in built on the ZXing decoder
 * compiled to WebAssembly. It is loaded only when needed, and its .wasm is
 * served from this site (public/zxing) rather than the library's default CDN,
 * so the content security policy needs only 'wasm-unsafe-eval', not a new
 * host. Bump the file name with the zxing-wasm version when upgrading.
 */

interface DetectedBarcode {
  rawValue: string
  format: string
}

interface BarcodeDetectorLike {
  detect(source: CanvasImageSource): Promise<DetectedBarcode[]>
}

interface BarcodeDetectorConstructor {
  new (options?: { formats?: string[] }): BarcodeDetectorLike
  getSupportedFormats?: () => Promise<string[]>
}

/** The retail symbologies. Narrowing the list makes detection faster. */
const FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'itf', 'code_128']

/** Four frames a second. Enough to feel instant, cheap enough not to cook a phone. */
const FRAME_INTERVAL_MS = 250

/** How long the same code is ignored after it reads. */
const REPEAT_GUARD_MS = 2500

const ZXING_WASM_URL = '/zxing/zxing_reader-3.1.6.wasm'

/** The library's BarcodeDetector, with its decoder pointed at our own copy. */
async function fallbackConstructor(): Promise<BarcodeDetectorConstructor> {
  const lib = await import('barcode-detector/ponyfill')
  await lib.prepareZXingModule({
    overrides: {
      locateFile: (path: string, prefix: string) =>
        path.endsWith('.wasm') ? ZXING_WASM_URL : prefix + path,
    },
    fireImmediately: true,
  })
  return lib.BarcodeDetector as unknown as BarcodeDetectorConstructor
}

function detectorConstructor(): BarcodeDetectorConstructor | null {
  if (typeof window === 'undefined') return null
  const ctor = (window as unknown as { BarcodeDetector?: BarcodeDetectorConstructor })
    .BarcodeDetector
  return typeof ctor === 'function' ? ctor : null
}

/** What the camera last made of a frame, for the line under the preview. */
export type CameraNotice =
  | { kind: 'read'; code: string }
  /** Letters: a shipping label or an FNSKU, not the number on a bottle. */
  | { kind: 'rejected'; text: string }

export interface BarcodeCameraOptions {
  /** Return false to keep reading; anything else stops the camera's reads. */
  onDetect: (code: string) => boolean | void | Promise<boolean | void>
  /** Told about a code with letters in it. The camera keeps reading. */
  onRejected?: (text: string) => void
  /** How long the same code is ignored. */
  repeatGuardMs?: number
  /**
   * When true the guard runs from the last time the code was SEEN rather than
   * the last time it was accepted, so a bottle left sitting in frame never
   * counts twice; it has to leave the frame for `repeatGuardMs` first. Right
   * for counting, where every accepted read is +1.
   */
  holdGuard?: boolean
}

/**
 * The camera loop, without any chrome: open the rear camera in HD, decode the
 * middle band four times a second, and hand each new code over.
 *
 * Mount it to start the camera, unmount it to stop. Pair it with
 * `CameraPreview` for the video and the guide box.
 */
export function useBarcodeCamera({
  onDetect,
  onRejected,
  repeatGuardMs = REPEAT_GUARD_MS,
  holdGuard = false,
}: BarcodeCameraOptions) {
  const videoRef = React.useRef<HTMLVideoElement>(null)
  // A capability, not state — read straight from the browser rather than
  // written into React by an effect. The server snapshot is `false` so the
  // markup that renders before hydration is the one that needs no camera.
  const supported = React.useSyncExternalStore(
    () => () => {},
    // Any browser with a camera API can read now: natively, or through the
    // WebAssembly fallback loaded in the effect below.
    () => Boolean(navigator.mediaDevices?.getUserMedia),
    () => false
  )
  const [error, setError] = React.useState<string | null>(null)
  // The last thing the camera read, shown on screen so the person holding the
  // phone can see it worked (or why it did not count).
  const [notice, setNotice] = React.useState<CameraNotice | null>(null)

  const onDetectRef = React.useRef(onDetect)
  const onRejectedRef = React.useRef(onRejected)
  React.useEffect(() => {
    onDetectRef.current = onDetect
    onRejectedRef.current = onRejected
  }, [onDetect, onRejected])

  // Read once: the loop is set up once per mount.
  const guardRef = React.useRef({ ms: repeatGuardMs, hold: holdGuard })

  React.useEffect(() => {
    if (!navigator.mediaDevices?.getUserMedia) return

    let stream: MediaStream | null = null
    let timer: number | null = null
    let stopped = false
    const guard = guardRef.current

    const start = async () => {
      try {
        // Ask for HD. Left to its default an iPhone opens the camera at
        // 640x480, where a barcode at a comfortable distance is too few pixels
        // to read, and moving closer to make it bigger passes the lens's
        // closest focus. At 1080p the bars read from 15 to 20 cm, in focus.
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1920 },
            height: { ideal: 1080 },
          },
          audio: false,
        })
        if (stopped) {
          stream.getTracks().forEach((t) => t.stop())
          return
        }
        const video = videoRef.current
        if (!video) return
        video.srcObject = stream
        await video.play()

        // Where the browser allows it (Chrome on Android, newer Safari), zoom
        // in a little so the phone can be held back at a distance it focuses
        // at. Feature-detected; a browser without it simply skips this.
        try {
          const track = stream.getVideoTracks()[0]
          const caps = (track.getCapabilities?.() ?? {}) as { zoom?: { min: number; max: number } }
          if (caps.zoom && caps.zoom.max >= 1.5) {
            await track.applyConstraints({
              advanced: [{ zoom: Math.min(2, caps.zoom.max) } as MediaTrackConstraintSet],
            })
          }
        } catch {
          // Zoom is a nicety; the scanner works without it.
        }

        // Each tick decodes the middle band of the frame, where the guide box
        // is drawn, at full resolution. A smaller picture decodes faster and
        // the person aims at the box anyway. Every third tick looks at the
        // whole frame in case the bottle sits off centre.
        const canvas = document.createElement('canvas')
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        let tickCount = 0

        let Ctor = detectorConstructor()
        if (!Ctor) {
          try {
            Ctor = await fallbackConstructor()
          } catch {
            setError('The barcode reader could not load. Type the number below instead.')
            return
          }
        }
        if (stopped) return
        const detector = new Ctor({ formats: FORMATS })

        // The same bottle stays in frame for a second or two after it reads.
        // Without this, a scanner left open would add it four times a second.
        let lastCode = ''
        let lastAt = 0
        // A slow decode must not overlap the next tick and report twice.
        let busy = false

        const tick = async () => {
          if (stopped || busy || !videoRef.current || videoRef.current.readyState < 2) return
          busy = true
          try {
            const v = videoRef.current
            const vw = v.videoWidth
            const vh = v.videoHeight
            let source: CanvasImageSource = v
            tickCount += 1
            if (ctx && vw > 0 && vh > 0 && tickCount % 3 !== 0) {
              const sw = Math.round(vw * 0.8)
              const sh = Math.round(vh * 0.5)
              canvas.width = sw
              canvas.height = sh
              ctx.drawImage(v, (vw - sw) / 2, (vh - sh) / 2, sw, sh, 0, 0, sw, sh)
              source = canvas
            }
            const found = await detector.detect(source)
            if (stopped) return
            const reading = readBarcode(found[0]?.rawValue)
            if (reading.kind === 'empty') return
            // A digits-only read under 8 is a partial decode of a real code,
            // not a code. Ignore it and wait for the whole thing.
            if (reading.kind === 'code' && reading.code.length < 8) return

            const key = reading.kind === 'code' ? reading.code : reading.text
            const at = performance.now()
            const repeat = key === lastCode && at - lastAt < guard.ms
            if (repeat) {
              if (guard.hold) lastAt = at
              return
            }
            lastCode = key
            lastAt = at

            if (reading.kind === 'not_product') {
              setNotice({ kind: 'rejected', text: reading.text })
              onRejectedRef.current?.(reading.text)
              return
            }

            setNotice({ kind: 'read', code: reading.code })
            navigator.vibrate?.(40)

            const keepOpen = (await onDetectRef.current(reading.code)) === false
            if (!keepOpen) {
              stopped = true
              return
            }
          } catch {
            // A frame that will not decode is the normal case, not an error.
          } finally {
            busy = false
          }
        }

        timer = window.setInterval(tick, FRAME_INTERVAL_MS)
      } catch (err) {
        setError(
          err instanceof DOMException && err.name === 'NotAllowedError'
            ? 'The camera was blocked. Allow it in your browser settings, or type the number below.'
            : 'The camera could not be started. Type the number below instead.'
        )
      }
    }

    void start()

    return () => {
      stopped = true
      if (timer !== null) window.clearInterval(timer)
      stream?.getTracks().forEach((t) => t.stop())
    }
  }, [])

  return { videoRef, supported, error, notice }
}

/**
 * The video and the guide box. The whole frame is shown (contain, not cover),
 * so what is on screen is what the camera sees. The box marks the band that is
 * read most often; it is the same 80% by 50% the decoder crops.
 */
export function CameraPreview({
  videoRef,
  notice,
  className,
}: {
  videoRef: React.RefObject<HTMLVideoElement | null>
  notice: CameraNotice | null
  className?: string
}) {
  return (
    <div className={`relative aspect-video w-full overflow-hidden bg-black ${className ?? ''}`}>
      <video
        ref={videoRef}
        playsInline
        muted
        className="h-full w-full object-contain"
        aria-label="Camera preview"
      />
      <div
        aria-hidden
        className={`pointer-events-none absolute left-[10%] top-[25%] h-1/2 w-4/5 border-2 ${
          notice?.kind === 'read'
            ? 'border-emerald-400'
            : notice?.kind === 'rejected'
              ? 'border-amber-400'
              : 'border-white/80'
        }`}
      />
    </div>
  )
}

export function BarcodeCameraScanner({
  onDetect,
  onClose,
  title = 'Scan a barcode',
}: {
  /** Return true to close the scanner; false keeps it open for another read. */
  onDetect: (code: string) => boolean | void | Promise<boolean | void>
  onClose: () => void
  title?: string
}) {
  const [manual, setManual] = React.useState('')
  const [manualError, setManualError] = React.useState<string | null>(null)

  const onDetectRef = React.useRef(onDetect)
  React.useEffect(() => {
    onDetectRef.current = onDetect
  }, [onDetect])

  const { videoRef, supported, error, notice } = useBarcodeCamera({
    onDetect: (code) => {
      // The number field shows what the camera read, so it can be corrected.
      setManual(code)
      return onDetectRef.current(code)
    },
  })

  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  function submitManual(e: React.FormEvent) {
    e.preventDefault()
    const reading = readBarcode(manual)
    if (reading.kind === 'not_product') {
      setManualError(notProductBarcodeMessage(reading.text))
      return
    }
    if (reading.kind === 'empty' || reading.code.length < 8) {
      setManualError('A barcode is at least 8 digits.')
      return
    }
    setManualError(null)
    void onDetectRef.current(reading.code)
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="camera_scan_title"
        onClick={(e) => e.stopPropagation()}
        className="relative max-h-[calc(100dvh-2rem)] w-full max-w-md overflow-y-auto border border-[var(--color-border)] bg-[var(--color-surface)] p-6"
      >
        <button
          type="button"
          onClick={onClose}
          className="absolute right-2 top-2 flex h-9 w-9 items-center justify-center text-[var(--color-muted)] hover:text-[var(--color-foreground)]"
          aria-label="Close"
        >
          <X className="h-4 w-4" strokeWidth={1.5} />
        </button>

        <h2 id="camera_scan_title" className="display flex items-center gap-2 text-2xl">
          <Camera className="h-5 w-5 text-[var(--color-muted)]" strokeWidth={1.5} aria-hidden />
          {title}
        </h2>

        {!supported ? (
          <p className="mt-4 border-l-2 border-[var(--color-accent)] bg-[var(--color-clay-soft)] p-3 text-sm text-[var(--color-muted)] dark:bg-[var(--color-background)]">
            This browser has no camera access here. A handheld scanner works everywhere, and
            the number underneath the bars can be typed in below.
          </p>
        ) : (
          <>
            <CameraPreview videoRef={videoRef} notice={notice} className="mt-4" />
            {error ? (
              <p className="mt-3 text-sm text-red-700 dark:text-red-400">{error}</p>
            ) : (
              <p className="mt-3 text-xs text-[var(--color-muted)]" aria-live="polite">
                {notice?.kind === 'rejected' ? (
                  <span className="text-amber-800 dark:text-amber-400">
                    {notProductBarcodeMessage(notice.text)}
                  </span>
                ) : notice ? (
                  <span className="text-emerald-800 dark:text-emerald-400">
                    Read {notice.code}. Looking it up.
                  </span>
                ) : (
                  <>
                    Hold the barcode inside the box, about 15 to 20 cm (6 to 8 inches) away.
                    It reads on its own, no button needed. If it blurs, move back a little.
                  </>
                )}
              </p>
            )}
          </>
        )}

        <form onSubmit={submitManual} className="mt-5 border-t border-[var(--color-border)] pt-5">
          <Field
            label="Or type the number"
            htmlFor="manual_barcode"
            hint="The digits printed under the bars."
            error={manualError ?? undefined}
          >
            <Input
              id="manual_barcode"
              inputMode="numeric"
              autoComplete="off"
              value={manual}
              onChange={(e) => setManual(e.target.value)}
              placeholder="0123456789012"
            />
          </Field>
          {manual.length > 0 && normalizeBarcode(manual) && !isValidGtin(normalizeBarcode(manual)!) && (
            <p className="mt-1.5 text-xs text-[var(--color-muted)]">
              That is not a standard check-digit match. Worth a second look before saving.
            </p>
          )}
          <Button type="submit" size="sm" className="mt-4">
            Look it up
          </Button>
        </form>
      </div>
    </div>
  )
}
