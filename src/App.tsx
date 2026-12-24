import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { elapsedFocusSeconds, groupTimelineEvents, incompleteFirst, remainingSeconds, resolveWorkEntryTask, schedulesByTime, validScheduleRange, type DailySchedule, type DayTask, type EntryType, type Importance, type ReviewLevel, type Urgency } from './domain/model'
import { useWorklog } from './application/useWorklog'
import { NAV_ITEMS, navigationAction, type NavItem } from './application/navigation'
import LongTermWork, { WorkloadSelect } from './components/LongTermWork'
import { LONG_TERM_FOCUS_PREFIX, WORKLOAD_LABELS, type LongTermItem, type Workload } from './domain/longTerm'

const quadrants: Array<{ key: string; title: string; note: string; importance: Importance; urgency: Urgency }> = [
  { key: 'important-urgent', title: '重要 · 紧急', note: '今天优先推进', importance: 'important', urgency: 'urgent' },
  { key: 'important-relaxed', title: '重要 · 稍缓', note: '安排深度工作', importance: 'important', urgency: 'relaxed' },
  { key: 'secondary-urgent', title: '次要 · 紧急', note: '快速处理或委派', importance: 'secondary', urgency: 'urgent' },
  { key: 'secondary-relaxed', title: '次要 · 稍缓', note: '暂不紧急', importance: 'secondary', urgency: 'relaxed' },
]
const entryLabels: Record<EntryType, string> = { progress: '进度', idea: '想法', decision: '决定', blocker: '阻塞', result: '结果' }
const levelLabels: Record<ReviewLevel, string> = { key: '关键', normal: '普通', scratch: '草稿' }
const formatClock = (iso: string) => new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso))
const formatSeconds = (seconds: number) => `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
const ignore = (promise: Promise<unknown>) => { void promise.catch(() => undefined) }

export function CompletionMark() {
  return <svg viewBox="0 0 12 12" aria-hidden="true" focusable="false">
    <path d="M2.1 6.2 4.8 8.7 9.9 3" />
  </svg>
}

async function notify(title: string, body: string) {
  if ('__TAURI_INTERNALS__' in window) {
    const { isPermissionGranted, requestPermission, sendNotification } = await import('@tauri-apps/plugin-notification')
    let allowed = await isPermissionGranted()
    if (!allowed) allowed = (await requestPermission()) === 'granted'
    if (allowed) sendNotification({ title, body })
  } else if ('Notification' in window && Notification.permission === 'granted') {
    new Notification(title, { body })
  }
}

function App() {
  const worklog = useWorklog()
  const { day } = worklog
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [childFor, setChildFor] = useState<string | null>(null)
  const [quickCreateQuadrant, setQuickCreateQuadrant] = useState<string | null>(null)
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null)
  const [longTermItems, setLongTermItems] = useState<LongTermItem[]>([])
  const longTermParents = useMemo(() => longTermItems.filter((item) => item.parentId === null), [longTermItems])
  const activeLongTermParents = useMemo(() => longTermParents.filter((item) => !item.completed), [longTermParents])
  const [pauseOpen, setPauseOpen] = useState(false)
  const [pauseReason, setPauseReason] = useState('')
  const [tick, setTick] = useState(Date.now())
  const [thought, setThought] = useState('')
  const [entryType, setEntryType] = useState<EntryType>('idea')
  const [reviewLevel, setReviewLevel] = useState<ReviewLevel>('normal')
  const completing = useRef(false)

  useEffect(() => {
    const timer = window.setInterval(() => setTick(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  const activeLongTermTitle = longTermParents.find((item) => item.id === day.focus?.longTermId)?.title ?? day.focus?.longTermTitle
  const activeKey = day.focus?.longTermId ? LONG_TERM_FOCUS_PREFIX + day.focus.longTermId : day.focus?.taskId
  const dailyTargets = day.tasks.filter((task) => !task.parentId && task.status !== 'completed')
    .map((task) => ({ id: task.id, label: `${task.displayCode} ${task.title}` }))
  const longTermTargets = activeLongTermParents
    .map((item) => ({ id: LONG_TERM_FOCUS_PREFIX + item.id, label: item.title }))
  const availableTargets = [...dailyTargets, ...longTermTargets]
  const activeTask = day.tasks.find((task) => task.id === day.focus?.taskId)
  const activeLabel = activeLongTermTitle ? `长期 · ${activeLongTermTitle}` : activeTask ? `${activeTask.displayCode} ${activeTask.title}` : null
  const selectedTarget = availableTargets.find((item) => item.id === selectedTaskId) ?? availableTargets[0]
  const selectedLabel = selectedTarget?.id.startsWith(LONG_TERM_FOCUS_PREFIX) ? `长期 · ${selectedTarget.label}` : selectedTarget?.label
  const thoughtTask = resolveWorkEntryTask(day.tasks, day.focus?.taskId ?? null, selectedTaskId)
  const timelineGroups = useMemo(() => groupTimelineEvents(day.timeline.filter((item) => item.visibility !== 'hidden')), [day.timeline])
  const left = day.rest ? remainingSeconds(day.rest, tick) : day.focus?.timerMode === 'count_up' ? elapsedFocusSeconds(day.focus, tick) : day.focus ? remainingSeconds(day.focus, tick) : worklog.timerMode === 'countUp' ? 0 : worklog.workMinutes * 60

  useEffect(() => {
    if ('__TAURI_INTERNALS__' in window) { completing.current = false; return }
    const running = day.rest ?? day.focus
    if (!running) { completing.current = false; return }
    if (day.focus?.timerMode === 'count_up' || running.status !== 'running' || left > 0 || completing.current) return
    completing.current = true
    const operation = day.rest ? worklog.completeRest() : worklog.completeFocus('elapsed')
    operation.catch(() => { completing.current = false })
  }, [day.focus, day.rest, left, worklog])

  function createTask(title: string, importance: Importance, urgency: Urgency, parentId: string | null, plannedStart: string | null, plannedEnd: string | null, workload: Workload | null) {
    ignore(worklog.createTask(title, importance, urgency, parentId, plannedStart, plannedEnd, workload))
    setChildFor(null)
    setQuickCreateQuadrant(null)
  }

  function updateTask(task: DayTask, title: string, plannedStart: string | null, plannedEnd: string | null, importance: Importance | null, urgency: Urgency | null, workload: Workload | null) {
    ignore(worklog.updateTask(task.id, title, plannedStart, plannedEnd, importance, urgency, workload).then(() => setEditingTaskId(null)))
  }

  function moveTask(task: DayTask, parentId: string | null, title: string, workload: Workload | null) {
    ignore(worklog.moveTaskToLongTerm(task.id, parentId, title, workload).then(() => {
      setEditingTaskId(null)
      setChildFor((current) => current === task.id ? null : current)
      window.dispatchEvent(new Event('worklog:long-term-changed'))
    }))
  }

  function editTask(task: DayTask, hasChildren = false) {
    return <TaskEditForm task={task} onSave={updateTask} onCancel={() => setEditingTaskId(null)}
      onMove={moveTask} longTermParents={activeLongTermParents} hasChildren={hasChildren} busy={worklog.busy}/>
  }

  function toggleTask(task: DayTask) {
    ignore(worklog.setTaskStatus(task.id, task.status === 'completed' ? 'not_started' : 'completed'))
  }

  function saveSchedule(scheduleId: string | null, title: string, plannedStart: string, plannedEnd: string) {
    ignore(worklog.saveSchedule(scheduleId, title, plannedStart, plannedEnd))
  }

  function pauseFocus(event: FormEvent) {
    event.preventDefault()
    const reason = pauseReason.trim()
    if (!reason) return
    ignore(worklog.pauseFocus(reason).then(() => {
      setPauseReason('')
      setPauseOpen(false)
    }))
  }

  function chooseFocusTask(taskId: string) {
    if (day.focus) ignore(worklog.switchFocus(taskId))
    else setSelectedTaskId(taskId)
  }

  function addThought(event: FormEvent) {
    event.preventDefault()
    const content = thought.trim()
    if (!content) return
    ignore(worklog.addWorkEntry(content, entryType, reviewLevel, day.focus?.taskId ?? thoughtTask?.id ?? null))
    setThought('')
  }

  function navigate(item: NavItem) {
    const action = navigationAction(item)
    window.requestAnimationFrame(() => {
      if (action === 'top') window.scrollTo({ top: 0, behavior: 'smooth' })
      else window.dispatchEvent(new Event(action))
    })
  }

  return <div className="app-shell">
    <aside className="sidebar">
      <div className="brand"><span className="brand-mark">W</span><div><strong>Worklog</strong><small>工作记录与计划</small></div></div>
      <nav>{NAV_ITEMS.map((item, index) => <button type="button" key={item} className={item === '我的一天' ? 'active' : ''} aria-current={item === '我的一天' ? 'page' : undefined} onClick={() => navigate(item)}><span>{['☀', '▣', '▤', '⬡', '◇', '▥', '⚙'][index]}</span>{item}</button>)}</nav>
      <div className="sidebar-foot"><span className="status-dot"/>本地存储</div>
    </aside>

    <main>
      <header className="topbar"><div><p>{new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' }).format(new Date())}</p><h1>我的一天</h1></div><div className="top-actions"><span>{day.tasks.filter((task) => task.status === 'completed').length}/{day.tasks.length} 已完成</span><button className="round">•••</button></div></header>
      {worklog.error && <div className="error-banner"><span>{worklog.error}</span><button onClick={worklog.clearError}>关闭</button></div>}

      <section className={`focus-strip ${day.rest ? 'resting' : ''}`}>
        <div className="timer-ring"><strong>{formatSeconds(left)}</strong><span>{day.rest ? (day.rest.status === 'running' ? '休息中' : '休息暂停') : day.focus ? (day.focus.status === 'running' ? '专注中' : '已暂停') : '准备专注'}</span></div>
        <div className="focus-copy"><small>{day.rest ? '当前休息' : '当前专注'}</small><h2>{day.rest ? (day.rest.restKind === 'long' ? '长休息' : '短休息') : activeLabel ?? selectedLabel ?? '先选择一项任务'}</h2><p>{day.rest ? '休息结束后可开始下一轮专注。' : day.focus ? '记录会自动关联到当前任务' : '选择任务后开始计时'}</p>
          {!day.rest && (availableTargets.length > 0 || activeKey) && <select aria-label="专注目标" className="focus-picker" disabled={worklog.busy} value={activeKey ?? selectedTarget?.id ?? ''} onChange={(event) => chooseFocusTask(event.target.value)}>
            {activeKey && !availableTargets.some((item) => item.id === activeKey) && <option value={activeKey}>{activeLabel ?? '当前任务'}</option>}
            {dailyTargets.length > 0 && <optgroup label="今日任务">{dailyTargets.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</optgroup>}
            {longTermTargets.length > 0 && <optgroup label="长期工作">{longTermTargets.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</optgroup>}
          </select>}
        </div>
        <div className="focus-actions">
          {!day.focus && !day.rest && selectedTarget && <button disabled={worklog.busy} className="primary" onClick={() => ignore(worklog.startFocus(selectedTarget.id))}>▶ 开始专注</button>}
          {day.focus && <><button disabled={worklog.busy} className="secondary" onClick={() => day.focus?.status === 'running' ? setPauseOpen(true) : ignore(worklog.resumeFocus())}>{day.focus.status === 'running' ? 'Ⅱ 暂停' : '▶ 继续'}</button><button className="text-button" onClick={() => ignore(worklog.completeFocus('early_complete'))}>{day.focus.timerMode === 'count_up' ? '结束专注' : '提前完成'}</button><button className="text-button danger" onClick={() => ignore(worklog.completeFocus('abandoned'))}>放弃</button></>}
          {day.rest && <><button disabled={worklog.busy} className="secondary" onClick={() => ignore(day.rest?.status === 'running' ? worklog.pauseRest() : worklog.resumeRest())}>{day.rest.status === 'running' ? 'Ⅱ 暂停休息' : '▶ 继续休息'}</button><button className="text-button" onClick={() => ignore(worklog.skipRest())}>跳过休息</button></>}
        </div>
      </section>

      <div className="content-grid">
        <section className="tasks-panel">
          <LongTermWork onItemsChange={setLongTermItems}/>
          <div className="section-heading"><div><h2>今日安排</h2><p>按重要性与紧急性分类</p></div><TaskForm compact onCreate={createTask}/></div>
          <div className="quadrants">{quadrants.map((quadrant) => {
            const tasks = incompleteFirst(day.tasks.filter((task) => !task.parentId && task.importance === quadrant.importance && task.urgency === quadrant.urgency))
            return <article className="quadrant" key={quadrant.key}>
              <header><div><h3>{quadrant.title}</h3><small>{quadrant.note}</small></div><div className="quadrant-actions"><span>{tasks.length}</span><button type="button" title={`在${quadrant.title}中新建任务`} aria-label={`在${quadrant.title}中新建任务`} onClick={() => setQuickCreateQuadrant(quickCreateQuadrant === quadrant.key ? null : quadrant.key)}>＋</button></div></header>
              {quickCreateQuadrant === quadrant.key && <TaskForm importance={quadrant.importance} urgency={quadrant.urgency} onCreate={createTask} onCancel={() => setQuickCreateQuadrant(null)}/>}
              <div className="task-list">{tasks.length === 0 && <p className="empty">暂时没有事项</p>}{tasks.map((task) => {
                const children = incompleteFirst(day.tasks.filter((child) => child.parentId === task.id))
                return <div key={task.id} className={`task-card ${task.status === 'completed' ? 'done' : ''} ${selectedTarget?.id === task.id ? 'selected' : ''}`} onClick={() => setSelectedTaskId(task.id)}>
                  <button type="button" className="check" aria-label={`${task.status === 'completed' ? '标记为未完成' : '标记为已完成'}：${task.title}`} aria-pressed={task.status === 'completed'} onClick={(event) => { event.stopPropagation(); toggleTask(task) }}>{task.status === 'completed' && <CompletionMark />}</button>
                  <div className="task-body">
                    {editingTaskId === task.id ? editTask(task, children.length > 0) : <>
                      <div className="task-title-row"><strong><span>{task.displayCode}</span> {task.title}</strong><button type="button" className="edit-task" onClick={(event) => { event.stopPropagation(); window.dispatchEvent(new CustomEvent('worklog:open-inbox', { detail: task.id })) }}>待办箱</button><button type="button" className="edit-task" onClick={(event) => { event.stopPropagation(); setEditingTaskId(task.id) }}>编辑</button></div>
                      {task.plannedStart && <small>{task.plannedStart}–{task.plannedEnd}</small>}
                    </>}
                    {children.map((child) => editingTaskId === child.id
                      ? <div key={child.id}>{editTask(child)}</div>
                      : <div className="child" key={child.id}>
                        <button type="button" className="mini-check" aria-label={`${child.status === 'completed' ? '标记为未完成' : '标记为已完成'}：${child.title}`} aria-pressed={child.status === 'completed'} onClick={(event) => { event.stopPropagation(); toggleTask(child) }}>{child.status === 'completed' && <CompletionMark />}</button>
                        <span className={child.status === 'completed' ? 'strike' : ''}>{child.displayCode} {child.title}{child.plannedStart ? ` · ${child.plannedStart}–${child.plannedEnd}` : ''}{child.workload && <small className="workload-badge">{WORKLOAD_LABELS[child.workload]}</small>}</span>
                        <button type="button" className="edit-task child-edit" onClick={(event) => { event.stopPropagation(); setEditingTaskId(child.id) }}>编辑</button>
                      </div>)}
                    {childFor === task.id ? <TaskForm parentId={task.id} importance={task.importance} urgency={task.urgency} onCreate={createTask} onCancel={() => setChildFor(null)}/> : <button className="add-child" onClick={(event) => { event.stopPropagation(); setChildFor(task.id) }}>＋ 新建子任务</button>}
                  </div>
                </div>
              })}</div>
            </article>
          })}</div>
          <FixedSchedulePanel
            schedules={schedulesByTime(day.schedules)}
            busy={worklog.busy}
            onSave={saveSchedule}
            onCancel={(scheduleId) => ignore(worklog.cancelSchedule(scheduleId))}
          />
        </section>

        <aside className="timeline-panel">
          <div className="section-heading"><div><h2>今日记录</h2><p>任务进展与工作笔记</p></div><span className="live"><i/>{worklog.busy ? '写入中' : '实时'}</span></div>
          <form className="thought-form" onSubmit={addThought}><textarea value={thought} onChange={(event) => setThought(event.target.value)} placeholder="记录一个工作想法…"/><div>{activeLongTermTitle ? <span className="thought-task-tag" title={activeLongTermTitle}>关联长期任务</span> : thoughtTask && <span className="thought-task-tag" title={thoughtTask.title}>关联 {thoughtTask.displayCode}</span>}<select value={entryType} onChange={(event) => setEntryType(event.target.value as EntryType)}>{Object.entries(entryLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select><select value={reviewLevel} onChange={(event) => setReviewLevel(event.target.value as ReviewLevel)}>{Object.entries(levelLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select><button disabled={worklog.busy} type="submit">记录</button></div></form>
          <div className="timeline">{timelineGroups.length === 0 && <div className="timeline-empty"><b>暂无记录</b><span>任务进展和工作笔记会显示在这里。</span></div>}{[...timelineGroups].reverse().map((group) => <div className="event" key={group.id}><time>{formatClock(group.occurredAt)}</time><i/><div className="event-group">{group.events.map((item) => <div className="event-entry" key={item.id}><p>{item.title}</p>{item.detail && <small>{item.detail}</small>}</div>)}</div></div>)}</div>
        </aside>
      </div>
    </main>
    {pauseOpen && <div className="pause-reason-backdrop" onMouseDown={() => setPauseOpen(false)}>
      <form className="pause-reason-dialog" onSubmit={pauseFocus} onMouseDown={(event) => event.stopPropagation()}>
        <header><div><small>FOCUS PAUSE</small><h2>为什么暂停？</h2></div><button type="button" onClick={() => setPauseOpen(false)}>×</button></header>
        <p>请填写暂停原因。</p>
        <textarea autoFocus required value={pauseReason} onChange={(event) => setPauseReason(event.target.value)} placeholder="例如：临时回复重要消息、等待资料下载、注意力涣散…"/>
        <footer><button type="button" className="cancel" onClick={() => setPauseOpen(false)}>取消</button><button type="submit" disabled={!pauseReason.trim() || worklog.busy}>确认暂停</button></footer>
      </form>
    </div>}
  </div>
}

function FixedSchedulePanel({ schedules, busy, onSave, onCancel }: {
  schedules: DailySchedule[]
  busy: boolean
  onSave: (scheduleId: string | null, title: string, start: string, end: string) => void
  onCancel: (scheduleId: string) => void
}) {
  const [editing, setEditing] = useState<DailySchedule | null | 'new'>(null)
  return <section className="fixed-schedule-block" aria-labelledby="fixed-schedule-title">
    <header>
      <div><h3 id="fixed-schedule-title">固定安排</h3><p>会议、预约等必须在特定时段进行的事项</p></div>
      <button type="button" disabled={busy} onClick={() => setEditing('new')}>＋ 新增安排</button>
    </header>
    {editing === 'new' && <ScheduleForm busy={busy} onSubmit={(title, start, end) => { onSave(null, title, start, end); setEditing(null) }} onCancel={() => setEditing(null)}/>}
    <div className="fixed-schedule-list">
      {!schedules.length && editing !== 'new' && <p className="fixed-schedule-empty">今天还没有固定安排。</p>}
      {schedules.map((schedule) => editing !== 'new' && editing?.id === schedule.id
        ? <ScheduleForm key={schedule.id} busy={busy} schedule={schedule} onSubmit={(title, start, end) => { onSave(schedule.id, title, start, end); setEditing(null) }} onCancel={() => setEditing(null)}/>
        : <article key={schedule.id}>
          <time>{schedule.plannedStart}<span>–</span>{schedule.plannedEnd}</time>
          <strong>{schedule.title}</strong>
          <div><button type="button" disabled={busy} onClick={() => setEditing(schedule)}>编辑</button><button type="button" className="danger" disabled={busy} onClick={() => onCancel(schedule.id)}>取消</button></div>
        </article>)}
    </div>
  </section>
}

function ScheduleForm({ schedule, busy, onSubmit, onCancel }: {
  schedule?: DailySchedule
  busy: boolean
  onSubmit: (title: string, start: string, end: string) => void
  onCancel: () => void
}) {
  const [title, setTitle] = useState(schedule?.title ?? '')
  const [start, setStart] = useState(schedule?.plannedStart ?? '14:00')
  const [end, setEnd] = useState(schedule?.plannedEnd ?? '15:00')
  const valid = Boolean(title.trim()) && validScheduleRange(start, end)
  return <form className="fixed-schedule-form" onSubmit={(event) => { event.preventDefault(); if (valid) onSubmit(title.trim(), start, end) }}>
    <input autoFocus value={title} onChange={(event) => setTitle(event.target.value)} placeholder="例如：部门例会" aria-label="固定安排内容"/>
    <span className="time-range"><input type="time" required value={start} onChange={(event) => setStart(event.target.value)} aria-label="开始时间"/><b>–</b><input type="time" required value={end} onChange={(event) => setEnd(event.target.value)} aria-label="结束时间"/></span>
    <button type="submit" disabled={busy || !valid}>保存</button>
    <button type="button" className="cancel" disabled={busy} onClick={onCancel}>取消</button>
    {title.trim() && !validScheduleRange(start, end) && <small>结束时间必须晚于开始时间。</small>}
  </form>
}

interface TaskFormProps {
  compact?: boolean
  parentId?: string | null
  importance?: Importance
  urgency?: Urgency
  onCreate: (title: string, importance: Importance, urgency: Urgency, parentId: string | null, start: string | null, end: string | null, workload: Workload | null) => void
  onCancel?: () => void
}

function TaskEditForm({ task, onSave, onCancel, onMove, longTermParents, hasChildren, busy }: {
  task: DayTask
  onSave: (task: DayTask, title: string, start: string | null, end: string | null, importance: Importance | null, urgency: Urgency | null, workload: Workload | null) => void
  onCancel: () => void
  onMove: (task: DayTask, parentId: string | null, title: string, workload: Workload | null) => void
  longTermParents: LongTermItem[]
  hasChildren: boolean
  busy: boolean
}) {
  const [title, setTitle] = useState(task.title)
  const [timed, setTimed] = useState(Boolean(task.plannedStart && task.plannedEnd))
  const [start, setStart] = useState(task.plannedStart ?? '09:00')
  const [end, setEnd] = useState(task.plannedEnd ?? '10:00')
  const [importance, setImportance] = useState(task.importance)
  const [urgency, setUrgency] = useState(task.urgency)
  const [workload, setWorkload] = useState<Workload | null>(task.workload ?? null)
  const [destination, setDestination] = useState('today')
  const moving = destination !== 'today'
  const targetParent = longTermParents.find((item) => item.id === destination)
  const canSave = !busy && Boolean(title.trim()) && (!moving || destination === 'new' || Boolean(targetParent))
  function submit(event: FormEvent) {
    event.preventDefault()
    if (!canSave) return
    const content = title.trim()
    if (moving) onMove(task, targetParent?.id ?? null, content, targetParent ? workload : null)
    else onSave(task, content, timed ? start : null, timed ? end : null, task.parentId ? null : importance, task.parentId ? null : urgency, task.parentId ? workload : null)
  }
  return <form className="task-edit-form" onSubmit={submit} onClick={(event) => event.stopPropagation()}>
    <input autoFocus value={title} onChange={(event) => setTitle(event.target.value)} aria-label={`修改${task.displayCode}内容`}/>
    <label className="workload-select">
      <span>保存到</span>
      <select value={destination} onChange={(event) => setDestination(event.target.value)}>
        <option value="today">今日安排</option>
        {!task.parentId && <option value="new">长期工作 · 新主任务</option>}
        {!hasChildren && longTermParents.map((item) => <option key={item.id} value={item.id}>长期工作 · {item.title}下的子事项</option>)}
      </select>
      {moving && <small>{hasChildren ? '现有子事项随主任务一起移入。' : '移入后从今日安排中移出，原日程记录保留。'}</small>}
      {task.parentId && !longTermParents.length && <small>建好长期主任务后，可将此子任务移入。</small>}
    </label>
    {!moving && <>
      {!task.parentId && <div className="task-edit-priority"><select aria-label="修改重要程度" value={importance} onChange={(event) => setImportance(event.target.value as Importance)}><option value="important">重要</option><option value="secondary">次要</option></select><select aria-label="修改紧急程度" value={urgency} onChange={(event) => setUrgency(event.target.value as Urgency)}><option value="urgent">紧急</option><option value="relaxed">稍缓</option></select></div>}
      <label><input type="checkbox" checked={timed} onChange={(event) => setTimed(event.target.checked)}/>安排时间</label>
      {timed && <span className="time-range"><input type="time" value={start} onChange={(event) => setStart(event.target.value)}/><b>–</b><input type="time" value={end} onChange={(event) => setEnd(event.target.value)}/></span>}
    </>}
    {(!moving && task.parentId || moving && targetParent) && <WorkloadSelect value={workload} onChange={setWorkload}/>}
    <div><button type="submit" disabled={!canSave}>{moving ? '移入长期工作' : '保存'}</button><button type="button" className="cancel" disabled={busy} onClick={onCancel}>取消</button></div>
  </form>
}

function TaskForm({ compact, parentId = null, importance: initialImportance = 'important', urgency: initialUrgency = 'urgent', onCreate, onCancel }: TaskFormProps) {
  const [open, setOpen] = useState(!compact)
  const [title, setTitle] = useState('')
  const [importance, setImportance] = useState<Importance>(initialImportance)
  const [urgency, setUrgency] = useState<Urgency>(initialUrgency)
  const [timed, setTimed] = useState(false)
  const [start, setStart] = useState('09:00')
  const [end, setEnd] = useState('10:00')
  const [workload, setWorkload] = useState<Workload | null>(null)
  if (!open) return <button className="primary small" onClick={() => setOpen(true)}>＋ 新建日程</button>
  return <form className={`task-form ${parentId ? 'child-form' : ''}`} onSubmit={(event) => { event.preventDefault(); if (!title.trim()) return; onCreate(title.trim(), importance, urgency, parentId, timed ? start : null, timed ? end : null, parentId ? workload : null); setTitle(''); if (compact) setOpen(false) }} onClick={(event) => event.stopPropagation()}>
    <input autoFocus={!compact} value={title} onChange={(event) => setTitle(event.target.value)} placeholder={parentId ? '子任务内容' : '输入新事项…'}/>
    {!parentId && <><select value={importance} onChange={(event) => setImportance(event.target.value as Importance)}><option value="important">重要</option><option value="secondary">次要</option></select><select value={urgency} onChange={(event) => setUrgency(event.target.value as Urgency)}><option value="urgent">紧急</option><option value="relaxed">稍缓</option></select><label className="time-toggle"><input type="checkbox" checked={timed} onChange={(event) => setTimed(event.target.checked)}/>安排时间</label>{timed && <span className="time-range"><input type="time" value={start} onChange={(event) => setStart(event.target.value)}/><b>–</b><input type="time" value={end} onChange={(event) => setEnd(event.target.value)}/></span>}</>}
    <button type="submit">保存</button>{(compact || onCancel) && <button type="button" className="cancel" onClick={() => { setTitle(''); if (compact) setOpen(false); onCancel?.() }}>取消</button>}
    {parentId && <WorkloadSelect value={workload} onChange={setWorkload}/>}
  </form>
}

export default App
