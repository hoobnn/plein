import { TRANSITIONS } from '@plein/nodes'
import { PresetSelect } from '../presets/PresetSelect'
import type { Engine } from '@plein/canvas-core'
import { currentResult, setParams } from '@plein/doc'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, assetUrls } from '../../api/client'
import { AssetDownloadButton } from '../../shell/AssetDownloadButton'
import { useAssetMetas } from '../../stores/assetMeta'
import { switchMode, useCanvas } from '../../stores/canvas'
import { Button } from '../../ui/Button'
import { EmptyState } from '../../ui/EmptyState'
import { Icon } from '../../ui/icons'
import { AnimatePresence } from '../../ui/motion'
import { Popover } from '../../ui/Popover'
import { Segmented } from '../../ui/Segmented'
import { Select } from '../../ui/Select'
import { Slider } from '../../ui/Slider'
import { useWindowKeyDown } from '../../ui/useWindowKeyDown'
import { useMediaLibrary } from '../media-library/store'
import { managePresets, paceSummary, usePresets } from '../presets/catalog'
import { PresetCover } from '../presets/PresetCover'
import { Volume } from '../sequence/fields/Volume'
import { useExportNotice } from '../sequence/useExportNotice'
import { cancelNode } from '../runs/run'
import {
  applyFilmDesign,
  exportFilm,
  filmClips,
  filmDefaults,
  filmDesign,
  generateMusic,
  generateVoices,
  missingVoices,
  musicOf,
  offerVideos,
  placeMusic,
  setMusic,
  syncFilm,
} from './film'
import { isBusy, seconds, sequencesOf, type StudioBoard } from './model'
import { plainKey } from './keys'
import { focusShot } from './store'

const clock = (value: number) =>
  `${Math.floor(value / 60)}:${String(Math.floor(value % 60)).padStart(2, '0')}`

/** 按镜头顺序连着看：有视频放视频，没有就用画面顶上，节奏从第一天就能感觉到。 */
export function FilmView({ engine, boards }: { engine: Engine; boards: StudioBoard[] }) {
  const all = useMemo(() => boards.flatMap((board) => board.shots), [boards])
  const metas = useAssetMetas(
    all.flatMap((shot) => [
      ...(shot.videoId ? [shot.videoId] : []),
      ...shot.voices.flatMap((voice) => (voice.assetId ? [voice.assetId] : [])),
    ]),
  )
  const clips = filmClips(engine, all, metas.get)
  const last = clips.at(-1)
  const total = last ? last.start + last.length : 0
  const sequence = sequencesOf(engine)[0]
  const musicNode = sequence && musicOf(engine, sequence.id)
  const song = musicNode?.assetId
  useExportNotice(sequence, '成片')
  const volume = Number(sequence?.params?.musicVolume ?? 0.35)
  const original = Number(sequence?.params?.clipVolume ?? 1)
  const captions = sequence?.params?.subtitles !== false
  const [time, setTime] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [starting, setStarting] = useState(false)
  const [musicAnchor, setMusicAnchor] = useState<HTMLElement | null>(null)
  const [musicDraft, setMusicDraft] = useState<string | null>(null)
  const closeMusic = () => {
    setMusicDraft(null)
    setMusicAnchor(null)
  }
  const [outputAnchor, setOutputAnchor] = useState<HTMLElement | null>(null)
  const audio = useRef<HTMLAudioElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const voice = useRef<HTMLAudioElement>(null)
  const now = useRef(0)
  const reel = useRef<HTMLDivElement>(null)
  /** 主动定位的次数：同一镜内拖动也要把画面对到新位置 */
  const [sought, setSought] = useState(0)
  const index = Math.max(
    0,
    clips.findLastIndex((clip) => clip.start <= time),
  )
  const clip = clips[index]
  const shot = clip?.shot
  const seek = useCallback((value: number) => {
    now.current = value
    setTime(value)
    setSought((count) => count + 1)
    if (audio.current) audio.current.currentTime = value
  }, [])
  useEffect(() => {
    const track = audio.current
    if (!playing) {
      track?.pause()
      return
    }
    if (track) track.volume = Math.min(1, volume)
    void track?.play().catch(() => {})
    let frame = 0
    let previous = performance.now()
    const tick = (at: number) => {
      // 有配乐时以配乐为准，画面跟着音乐走
      now.current =
        track && !track.paused && track.currentTime < track.duration
          ? track.currentTime
          : now.current + (at - previous) / 1000
      previous = at
      if (now.current >= total) {
        setPlaying(false)
        seek(0)
        return
      }
      setTime(now.current)
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [playing, total, seek, song, volume])
  useEffect(() => {
    const el = video.current
    if (!el || !clip) return
    el.playbackRate = clip.speed
    el.volume = Math.min(1, original)
    const at = clip.from + (now.current - clip.start) * clip.speed
    if (Math.abs(el.currentTime - at) > (playing ? 0.3 : 0.03)) el.currentTime = Math.max(0, at)
    if (playing) void el.play().catch(() => {})
    else el.pause()
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- 只在换镜头、定位、播放和暂停时对齐，不逐帧校正
  }, [playing, shot?.key, shot?.videoId, clip?.start, clip?.speed, sought, original])
  // 镜头多时，正在播放的那一段始终留在胶片条可见范围内
  useEffect(() => {
    reel.current
      ?.querySelector('[aria-current]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [index])
  // 配音一句接一句
  // 剪开的后半段接着念；单独挪到别处时不从头再念一遍
  const repeated = !!clip?.silent && clips[index - 1]?.shot !== shot
  const lineKey = (repeated ? [] : (shot?.voices ?? []))
    .flatMap((item) => (item.needed && item.assetId ? [item.assetId] : []))
    .join()
  useEffect(() => {
    const el = voice.current
    if (!el || !playing || !lineKey) return
    const queue = lineKey.split(',')
    let i = 0
    const play = () => {
      const id = queue[i++]
      if (!id) return
      el.src = assetUrls.original(id)
      void el.play().catch(() => {})
    }
    let timer: number | undefined
    const schedule = (seconds: number) => {
      if (seconds > 0) timer = window.setTimeout(play, seconds * 1000)
      else play()
    }
    const nextLine = () => schedule(clip?.lineGap ?? 0)
    el.addEventListener('ended', nextLine)
    schedule(clip?.lineDelay ?? 0)
    return () => {
      el.removeEventListener('ended', nextLine)
      window.clearTimeout(timer)
      el.pause()
    }
  }, [playing, lineKey, shot?.key, clip?.lineGap, clip?.lineDelay])
  useWindowKeyDown(
    (event) => {
      if (event.defaultPrevented || !clip || !plainKey(event)) return
      if (event.metaKey || event.ctrlKey || event.altKey) return
      const jump = (delta: number) => {
        const next = clips[index + delta]
        if (next) seek(next.start + 0.001)
      }
      if (event.key === ' ') {
        if (event.target instanceof Element && event.target.closest('button')) return
        setPlaying(!playing)
      } else if (event.key === 'ArrowLeft') seek(Math.max(0, now.current - 1))
      else if (event.key === 'ArrowRight') seek(Math.min(total, now.current + 1))
      else if (event.key === 'ArrowUp') jump(-1)
      else if (event.key === 'ArrowDown') jump(1)
      else return
      event.preventDefault()
    },
    { capture: true },
  )
  if (!clip || !shot)
    return (
      <EmptyState
        fill
        icon="timeline"
        title="暂无内容"
        hint="拆分镜头后，将在此按顺序预览成片。"
        action={
          <Button variant="primary" onClick={() => switchMode('story')}>
            编写故事
          </Button>
        }
      />
    )
  const readOnly = engine.doc.readOnly
  const videos = all.filter((item) => !item.videoId)
  const silent = missingVoices(all.filter((item) => item.imageId || item.videoId)).length
  const at = time - clip.start + 0.001
  const line = captions
    ? clip.cues.findLast((cue) => cue.start <= at && at <= cue.end + 0.002)
    : undefined
  const film = sequence && currentResult(sequence)?.value
  const filmId = film?.type === 'video' ? film.assetId : undefined
  const exporting = isBusy(sequence)
  const progress = sequence?.run?.progress
  const failure = sequence?.run?.status === 'failed' ? sequence.run.error : undefined
  const run = async (action: () => Promise<unknown>) => {
    setPlaying(false)
    setStarting(true)
    try {
      await action()
    } finally {
      setStarting(false)
    }
  }
  const openEditor = () => {
    if (videos.length === all.length) return offerVideos(engine, boards, '精剪')
    const id = syncFilm(engine, boards)
    if (!id) return
    setPlaying(false)
    useCanvas.getState().openSequence(id)
  }
  /** 配乐、字幕都记在剪辑上，第一次用到时才建 */
  const settings = () => syncFilm(engine, boards)
  return (
    <div className="studio-film">
      <div className="studio-screen">
        {shot.videoId ? (
          // oxlint-disable-next-line jsx-a11y/media-has-caption -- 字幕叠在画面上
          <video
            ref={video}
            key={shot.videoId}
            playsInline
            src={assetUrls.original(shot.videoId)}
            poster={assetUrls.variant(shot.videoId, 'poster')}
          />
        ) : shot.imageId ? (
          <img
            key={shot.imageId}
            alt={shot.title}
            src={assetUrls.variant(shot.imageId, 'thumb-1024')}
          />
        ) : (
          <p className="max-w-lg px-6 text-center text-lg text-ink-muted">{shot.title}</p>
        )}
        {line && (
          <p
            className="studio-subtitle"
            data-style={String(sequence?.params?.subtitleStyle ?? '常规')}
          >
            <span>{line.text}</span>
          </p>
        )}
      </div>
      {song && (
        // oxlint-disable-next-line jsx-a11y/media-has-caption -- 配乐没有字幕轨
        <audio ref={audio} preload="metadata" src={assetUrls.original(song)} />
      )}
      {/* oxlint-disable-next-line jsx-a11y/media-has-caption -- 台词已经显示为字幕 */}
      <audio ref={voice} />
      <Slider
        aria-label="播放位置"
        aria-valuetext={`${clock(time)}，共 ${clock(total)}`}
        className="flex-none"
        min={0}
        max={total}
        step={0.1}
        largeStep={1}
        value={Math.min(time, total)}
        onValueChange={seek}
        onKeyDown={(event) => {
          if (event.key !== ' ') return
          event.preventDefault()
          setPlaying(!playing)
        }}
      />
      <div className="studio-actions">
        <Button
          variant="primary"
          iconOnly
          size="lg"
          aria-label={playing ? '暂停' : '播放'}
          title={playing ? '暂停（空格）' : '播放（空格）'}
          onClick={() => setPlaying(!playing)}
        >
          <Icon name={playing ? 'pause' : 'play'} />
        </Button>
        <span className="text-sm tabular-nums">
          {clock(time)} <span className="text-ink-subtle">/ {clock(total)}</span>
        </span>
        <span className="studio-film-shot" title={shot.title}>
          {shot.index} · {shot.title}
        </span>
        {!readOnly && (
          <>
            {silent > 0 && (
              <Button
                variant="quiet"
                onClick={() => void run(() => generateVoices(engine, boards))}
              >
                生成 {silent} 句配音
              </Button>
            )}
            <Button
              variant="quiet"
              aria-expanded={!!musicAnchor}
              onClick={(event) =>
                musicAnchor ? closeMusic() : setMusicAnchor(event.currentTarget)
              }
            >
              <Icon name="music" size={16} />
              {musicNode?.busy ? '配乐生成中' : song ? '配乐' : '添加配乐'}
            </Button>
            <Button
              variant="quiet"
              aria-pressed={captions}
              onClick={() => {
                const id = settings()
                if (id) setParams(engine.doc, id, { subtitles: !captions })
              }}
            >
              <Icon name="captions" size={16} />
              {captions ? '字幕：开' : '字幕：关'}
            </Button>
            <Button
              variant="quiet"
              aria-expanded={!!outputAnchor}
              onClick={(event) => setOutputAnchor(outputAnchor ? null : event.currentTarget)}
            >
              <Icon name="sliders" size={16} />
              成片设置
            </Button>
            <Button variant="quiet" onClick={openEditor}>
              <Icon name="timeline" size={16} />
              精剪
            </Button>
          </>
        )}
        {filmId && !exporting && (readOnly || videos.length > 0) && (
          <AssetDownloadButton
            engine={engine}
            assetId={filmId}
            name="成片.mp4"
            label="下载成片"
            className="ui-btn ui-btn-secondary"
          />
        )}
        {!readOnly &&
          (exporting && sequence ? (
            <Button variant="secondary" onClick={() => void cancelNode(sequence.id)}>
              <span className="ui-spinner size-4" />
              导出中{progress ? ` ${Math.round(progress * 100)}%` : '…'} · 停止
            </Button>
          ) : (
            <Button
              variant="secondary"
              busy={starting}
              onClick={() => void run(() => exportFilm(engine, boards))}
            >
              <Icon name="download" size={16} />
              {filmId ? '重新导出' : '导出成片'}
            </Button>
          ))}
      </div>
      {failure && !exporting && (
        <p role="alert" className="ui-scrollbar max-h-16 overflow-y-auto text-xs text-danger">
          导出失败：{failure}
        </p>
      )}
      <AnimatePresence>
        {outputAnchor && (
          <Popover
            anchor={outputAnchor}
            onClose={() => setOutputAnchor(null)}
            label="成片设置"
            width={320}
          >
            <OutputPanel
              params={sequence?.params ?? filmDefaults(filmDesign(engine, all))}
              pace={paceSummary(clips)}
              apply={(design) => {
                if (settings()) applyFilmDesign(engine, design)
              }}
              onChange={(patch) => {
                const id = settings()
                if (id) setParams(engine.doc, id, patch)
              }}
            />
          </Popover>
        )}
        {musicAnchor && (
          <Popover anchor={musicAnchor} onClose={closeMusic} label="配乐" width={320}>
            <MusicPanel
              engine={engine}
              total={total}
              song={song}
              busy={!!musicNode?.busy}
              error={musicNode?.error}
              prompt={
                musicDraft ??
                musicNode?.prompt ??
                String(
                  sequence?.params?.studioMusic ?? filmDesign(engine, all).music?.template ?? '',
                )
              }
              openPresets={(text, create) => {
                setMusicDraft(text)
                setMusicAnchor(null)
                managePresets('music', create ? text.trim() : undefined)
              }}
              volume={volume}
              sequence={settings}
            />
          </Popover>
        )}
      </AnimatePresence>
      <div ref={reel} className="studio-reel ui-scrollbar" role="group" aria-label="全片镜头">
        {clips.map((item, i) => (
          <button
            key={`${item.shot.key}:${item.from}`}
            type="button"
            className="studio-reel-item"
            style={{ width: Math.max(56, item.length * 14) }}
            aria-label={`跳到第 ${item.shot.index} 镜 ${item.shot.title}`}
            aria-current={i === index ? 'true' : undefined}
            title={`${item.shot.index} · ${item.shot.title} · ${seconds(item.length)} 秒\n双击编辑镜头`}
            onClick={() => seek(item.start)}
            onDoubleClick={() => {
              focusShot(item.shot.key, item.shot.videoId ? 'video' : 'image')
            }}
          >
            {item.shot.imageId || item.shot.videoId ? (
              <img
                alt=""
                loading="lazy"
                src={
                  item.shot.imageId
                    ? assetUrls.variant(item.shot.imageId, 'thumb-256')
                    : assetUrls.variant(item.shot.videoId!, 'poster')
                }
              />
            ) : (
              <Icon name="image" size={16} />
            )}
            <span className="studio-reel-index">{item.shot.index}</span>
            {!item.shot.videoId && item.shot.imageId && (
              <span className="studio-reel-still" title="尚无视频，预览时以画面代替">
                画面
              </span>
            )}
          </button>
        ))}
      </div>
    </div>
  )
}

const OUTPUT_FIELDS = [
  { key: 'resolution', label: '分辨率', options: ['1080p', '720p'], initial: '1080p' },
  { key: 'subtitleStyle', label: '字幕样式', options: ['常规', '醒目', '底框'], initial: '常规' },
] as const

/** 导出成片时用的设置；重新导出后生效 */
function OutputPanel({
  params,
  pace,
  onChange,
  apply,
}: {
  params: Record<string, unknown>
  pace: string
  apply(design: import('@plein/nodes').CreativeDesign): void
  onChange(patch: Record<string, unknown>): void
}) {
  const transition = String(params.transition ?? '无')
  return (
    <div className="flex flex-col gap-4 p-2">
      {OUTPUT_FIELDS.map((field) => (
        <div key={field.key}>
          <span className="studio-label">{field.label}</span>
          <Segmented<string>
            label={field.label}
            layout="block"
            value={String(params[field.key] ?? field.initial)}
            options={field.options.map((value) => ({ value, label: value }))}
            onChange={(value) => onChange({ [field.key]: value })}
          />
        </div>
      ))}
      <div>
        <span className="studio-label">镜头转场</span>
        <PresetSelect
          kind="transition"
          placeholder="套用转场预设"
          onChange={(p) => {
            if (p) apply({ transition: p })
          }}
        />
        <Select
          aria-label="镜头转场"
          className="w-full"
          value={transition}
          options={TRANSITIONS.map((value) => ({ value, label: value }))}
          onChange={(value) => onChange({ transition: value })}
        />
        {transition !== '无' && (
          <p className="ui-help">默认转场时长 {Number(params.transitionDuration ?? 0.5)} 秒</p>
        )}
      </div>
      <div>
        <span className="studio-label">全片剪辑节奏</span>
        <PresetSelect
          kind="pacing"
          placeholder="套用剪辑节奏"
          onChange={(p) => {
            if (p) apply({ pacing: p })
          }}
        />
        {pace && <p className="mt-tight text-xs text-ink-muted">{pace}</p>}
        <p className="ui-help">统一片段倍速和对白间隔，保留每段的入点和出点。</p>
      </div>
      <Volume
        label="视频原声"
        aria="视频原声音量"
        value={Number(params.clipVolume ?? 1)}
        onChange={(clipVolume) => onChange({ clipVolume })}
      />
      <p className="text-xs text-ink-subtle">修改后需重新导出；已导出的成片不变</p>
    </div>
  )
}

function MusicPanel({
  engine,
  total,
  song,
  busy,
  error,
  prompt,
  openPresets,
  volume,
  sequence,
}: {
  engine: Engine
  total: number
  song?: string
  busy: boolean
  error?: string
  prompt: string
  openPresets(text: string, create: boolean): void
  volume: number
  sequence(): string | undefined
}) {
  const file = useRef<HTMLInputElement>(null)
  const styles = usePresets().filter((p) => p.kind === 'music')
  const [wish, setWish] = useState(prompt)
  const [pending, setPending] = useState(false)
  const act = async (run: (id: string) => Promise<unknown> | void) => {
    const id = sequence()
    if (!id) return
    setPending(true)
    try {
      await run(id)
    } catch (problem) {
      useCanvas.getState().notify((problem as Error).message)
    } finally {
      setPending(false)
    }
  }
  return (
    <div className="flex flex-col gap-4 p-2">
      {song && (
        <div className="flex items-center gap-2">
          {/* oxlint-disable-next-line jsx-a11y/media-has-caption -- 配乐没有字幕轨 */}
          <audio controls className="h-8 min-w-0 flex-1" src={assetUrls.original(song)} />
          <Button
            variant="quiet"
            size="sm"
            iconOnly
            aria-label="移除配乐"
            title="移除配乐"
            onClick={() => void act((id) => setMusic(engine, id, null))}
          >
            <Icon name="x" />
          </Button>
        </div>
      )}
      {song && (
        <Volume
          label="音量"
          aria="配乐音量"
          value={volume}
          onChange={(value) => void act((id) => setParams(engine.doc, id, { musicVolume: value }))}
        />
      )}
      <label className="block">
        <span className="studio-label">配乐描述</span>
        <textarea
          rows={2}
          value={wish}
          className="studio-input ui-scrollbar"
          placeholder="例如：克制的钢琴，后半段弦乐慢慢推上来"
          onChange={(event) => setWish(event.target.value)}
          onKeyDown={(event) => event.stopPropagation()}
        />
      </label>
      <div className="flex flex-wrap gap-1" role="group" aria-label="配乐风格">
        {styles.map(({ id, title: label, template: text, images }) => (
          <Button
            key={id}
            title={text}
            variant="secondary"
            size="xs"
            aria-pressed={wish === text}
            onClick={() => setWish(text)}
          >
            {images?.[0] && <PresetCover id={images[0]} className="size-5 rounded-sm" />}
            <span className="truncate">{label}</span>
          </Button>
        ))}
        {wish.trim() && !styles.some((p) => p.template === wish.trim()) && (
          <Button variant="quiet" size="xs" onClick={() => openPresets(wish, true)}>
            存为配乐风格
          </Button>
        )}
        <Button variant="quiet" size="xs" onClick={() => openPresets(wish, false)}>
          管理配乐风格
        </Button>
      </div>
      {error && <p className="text-xs text-danger">生成失败：{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          className="w-full"
          busy={busy || pending}
          disabled={!wish.trim()}
          onClick={() => void act((id) => generateMusic(engine, id, wish.trim(), total))}
        >
          <Icon name="sparkle" size={16} />
          {song ? '重新生成' : '生成配乐'}
        </Button>
        <Button variant="secondary" className="flex-1" onClick={() => file.current?.click()}>
          <Icon name="upload" size={16} />
          上传音乐
        </Button>
        <Button
          variant="secondary"
          className="flex-1"
          onClick={() =>
            useMediaLibrary.getState().show({
              pick: {
                title: '选择配乐',
                kind: 'audio',
                onPick: ([asset]) => {
                  if (asset)
                    void act((id) => placeMusic(engine, id, { ...asset, name: asset.title }))
                },
              },
            })
          }
        >
          <Icon name="audio" size={16} />
          从素材选择
        </Button>
        <input
          ref={file}
          hidden
          type="file"
          accept="audio/*"
          onChange={(event) => {
            const picked = event.target.files?.[0]
            event.target.value = ''
            if (picked) void act(async (id) => placeMusic(engine, id, await api.upload(picked)))
          }}
        />
      </div>
    </div>
  )
}
