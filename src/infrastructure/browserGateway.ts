import { elapsedFocusSeconds, id, localDate, nextDisplayCode, remainingSeconds, timelineEvent, validScheduleRange, type DailySchedule, type DayState, type DayTask, type TaskStatus } from '../domain/model'
import type { CloseDayRequest, CloseDayResult, CreateTaskRequest, EndOfDayPreview, SaveScheduleRequest, TimerSettings, UpdateTaskRequest, WorkEntryRequest, WorklogGateway } from '../application/gateway'
import { loadDay, loadStoredDay, saveDay } from './dayStorage'
import { LONG_TERM_FOCUS_PREFIX, saveLongTermItem, validateWorkload, workloadChange, WORKLOAD_LABELS, type LongTermItem, type MoveToLongTerm, type SaveLongTermItem } from '../domain/longTerm'
import { loadLongTermStorage, saveLongTermStorage } from './longTermStorage'

const commit = (day: DayState) => { saveDay(day); return structuredClone(day) }
const nextDate = (workDate: string) => {
  const [year, month, day] = workDate.split('-').map(Number)
  const next = new Date(Date.UTC(year, month - 1, day + 1))
  return next.toISOString().slice(0, 10)
}
const isCarryCandidate = (status: TaskStatus) => status !== 'completed' && status !== 'cancelled'

const findTask = (day: DayState, taskId: string) => {
  const task = day.tasks.find((item) => item.id === taskId)
  if (!task) throw new Error('任务不存在或已移出今天')
  return task
}

function focusTarget(day: DayState, taskId: string, allowCompleted = false) {
  if (taskId.startsWith(LONG_TERM_FOCUS_PREFIX)) {
    const itemId = taskId.slice(LONG_TERM_FOCUS_PREFIX.length)
    const item = loadLongTermStorage().items.find((entry) => entry.id === itemId && entry.parentId === null)
    if (!item || (item.completed && !allowCompleted)) throw new Error('请选择未完成的长期主任务')
    return { label: `长期 ${item.title}`, longTermId: item.id, longTermTitle: item.title }
  }
  const task = findTask(day, taskId)
  if (task.parentId) throw new Error('专注事项只能选择一级任务')
  return { label: `${task.displayCode} ${task.title}`, longTermId: null, longTermTitle: null }
}

export class BrowserGateway implements WorklogGateway {
  async listLongTermWork(): Promise<LongTermItem[]> {
    return loadLongTermStorage().items
  }

  async saveLongTermWork(input: SaveLongTermItem) {
    const storage = loadLongTermStorage()
    const next = saveLongTermItem(storage.items, input, id)
    const previous = storage.items.find((item) => item.id === input.id)
    const change = previous ? workloadChange(previous.workload, input.workload)
      : input.workload ? `，工作量：${WORKLOAD_LABELS[input.workload]}` : ''
    let eventType: string
    let action: string
    if (!previous) { eventType = 'created'; action = '新增' }
    else if (previous.completed !== input.completed) {
      eventType = input.completed ? 'completed' : 'reopened'
      action = input.completed ? '完成' : '重开'
    } else if (change) { eventType = 'workload_changed'; action = '调整' }
    else {
      saveLongTermStorage({ ...storage, items: next })
      return next
    }
    const parent = storage.items.find((item) => item.id === input.parentId)
    const title = parent ? `长期子事项：${parent.title} / ${input.title.trim()}` : `长期任务：${input.title.trim()}`
    const event = timelineEvent(`long_term.${eventType}`, `${action}${title}${change}`)
    saveLongTermStorage({ ...storage, items: next, activity: [...(storage.activity ?? []), { workDate: localDate(), event }] })
    return next
  }

  async moveTaskToLongTerm(input: MoveToLongTerm) {
    const day = loadDay(input.workDate)
    const source = findTask(day, input.instanceId)
    const children = day.tasks.filter((task) => task.parentId === source.id)
    if (source.parentId && !input.parentId) throw new Error('请为子任务选择一个长期主任务')
    if (children.length && input.parentId) throw new Error('有子任务的主任务只能整体移为长期主任务')
    if (day.focus?.taskId === source.id) throw new Error('请先结束该任务的进行中专注')
    const storage = loadLongTermStorage()
    if (input.parentId !== null && !storage.items.some((item) => item.id === input.parentId && item.parentId === null && !item.completed)) {
      throw new Error('所选长期主任务不存在或已完成，请先重开')
    }
    const moved = [source, ...children]
    const ids = new Set(moved.map((task) => task.permanentTaskId))
    const hasFuture = Object.keys(localStorage).filter((key) => key.startsWith('worklog.day.'))
      .map((key) => key.slice('worklog.day.'.length))
      .some((date) => date > input.workDate && loadStoredDay(date).tasks.some((task) => ids.has(task.permanentTaskId)))
    if (hasFuture) throw new Error('请先处理该任务的未来日程')
    let items = storage.items
    for (const task of moved) {
      const first = task.id === source.id
      items = saveLongTermItem(items, {
        id: null,
        parentId: first ? input.parentId : source.permanentTaskId,
        title: first ? input.title : task.title,
        workload: (first ? input.workload : task.workload) ?? null,
        completed: task.status === 'completed',
      }, () => task.permanentTaskId)
    }
    const change = workloadChange(source.workload, input.workload)
    const event = timelineEvent('task.moved_to_long_term', `任务${source.displayCode}移入长期工作：${input.title.trim()}${change}`)
    saveLongTermStorage({ ...storage, items, transfers: [...storage.transfers, { workDate: input.workDate, taskIds: [...ids], event }] })
    return loadDay(input.workDate)
  }

  async getDaySnapshot(workDate: string) { return structuredClone(loadDay(workDate)) }

  async createTask(input: CreateTaskRequest) {
    const day = loadDay(input.workDate)
    const parent = input.parentId ? findTask(day, input.parentId) : null
    validateWorkload(parent !== null, input.workload)
    const displayCode = nextDisplayCode(loadStoredDay(input.workDate).tasks, input.parentId)
    const task: DayTask = {
      id: id(), permanentTaskId: id(), parentId: input.parentId, displayCode, title: input.title,
      status: 'not_started', importance: parent?.importance ?? input.importance,
      urgency: parent?.urgency ?? input.urgency, plannedStart: input.plannedStart,
      plannedEnd: input.plannedEnd, createdAt: new Date().toISOString(), workload: input.workload ?? null,
    }
    const estimate = input.workload ? `，工作量：${WORKLOAD_LABELS[input.workload]}` : ''
    return commit({ ...day, tasks: [...day.tasks, task], timeline: [...day.timeline, timelineEvent('task.created', `新增任务${displayCode}：${input.title}${estimate}`)] })
  }

  async updateTask(input: UpdateTaskRequest) {
    const day = loadDay(input.workDate)
    const task = findTask(day, input.instanceId)
    validateWorkload(task.parentId !== null, input.workload)
    const title = input.title.trim()
    if (!title) throw new Error('任务内容不能为空')
    if ((input.plannedStart === null) !== (input.plannedEnd === null)) throw new Error('任务时间段无效')
    if ((input.importance === null) !== (input.urgency === null)) throw new Error('任务分类必须同时设置重要性和紧急性')
    if (task.parentId && input.importance !== null) throw new Error('只能修改一级任务的重要性和紧急性')
    const classification = input.importance && input.urgency ? { importance: input.importance, urgency: input.urgency } : null
    const change = workloadChange(task.workload, input.workload)
    const eventTitle = title === task.title && change ? `任务${task.displayCode}${change}` : `任务${task.displayCode}：变更为'${title}'${change}`
    return commit({
      ...day,
      tasks: day.tasks.map((item) => {
        let updated = item.permanentTaskId === task.permanentTaskId ? { ...item, title } : item
        if (item.id === input.instanceId) updated = { ...updated, plannedStart: input.plannedStart, plannedEnd: input.plannedEnd, workload: input.workload ?? null }
        if (classification && (item.id === input.instanceId || item.parentId === input.instanceId)) updated = { ...updated, ...classification }
        return updated
      }),
      timeline: [...day.timeline, timelineEvent('task.updated', eventTitle, 'detail', [input.plannedStart ? `安排时间：${input.plannedStart}–${input.plannedEnd}` : '未安排固定时间', classification ? `分类：${classification.importance === 'important' ? '重要' : '次要'} · ${classification.urgency === 'urgent' ? '紧急' : '稍缓'}` : null].filter(Boolean).join('；'))],
    })
  }

  async setTaskStatus(workDate: string, instanceId: string, status: TaskStatus) {
    const day = loadDay(workDate)
    const task = findTask(day, instanceId)
    const labels: Record<TaskStatus, string> = { not_started: '恢复', in_progress: '开始', waiting: '等待', blocked: '阻塞', completed: '完成', deferred: '延期', cancelled: '取消' }
    return commit({ ...day, tasks: day.tasks.map((item) => item.id === instanceId ? { ...item, status } : item), timeline: [...day.timeline, timelineEvent(`task.${status}`, `${labels[status]}任务${task.displayCode}`)] })
  }

  async saveSchedule(input: SaveScheduleRequest) {
    const day = loadDay(input.workDate)
    const title = input.title.trim()
    if (!title) throw new Error('固定安排内容不能为空')
    if (!validScheduleRange(input.plannedStart, input.plannedEnd)) throw new Error('固定安排时间段无效')
    const existing = input.scheduleId ? day.schedules.find((item) => item.id === input.scheduleId) : null
    if (input.scheduleId && !existing) throw new Error('固定安排不存在或已取消')
    const schedule: DailySchedule = existing
      ? { ...existing, title, plannedStart: input.plannedStart, plannedEnd: input.plannedEnd }
      : { id: id(), title, plannedStart: input.plannedStart, plannedEnd: input.plannedEnd, createdAt: new Date().toISOString() }
    const schedules = existing ? day.schedules.map((item) => item.id === schedule.id ? schedule : item) : [...day.schedules, schedule]
    const eventTitle = existing ? `修改固定安排：${input.plannedStart}–${input.plannedEnd} ${title}` : `新增固定安排：${input.plannedStart}–${input.plannedEnd} ${title}`
    return commit({ ...day, schedules, timeline: [...day.timeline, timelineEvent(existing ? 'schedule.updated' : 'schedule.created', eventTitle, 'detail')] })
  }

  async cancelSchedule(workDate: string, scheduleId: string) {
    const day = loadDay(workDate)
    const schedule = day.schedules.find((item) => item.id === scheduleId)
    if (!schedule) throw new Error('固定安排不存在或已取消')
    return commit({ ...day, schedules: day.schedules.filter((item) => item.id !== scheduleId), timeline: [...day.timeline, timelineEvent('schedule.cancelled', `取消固定安排：${schedule.plannedStart}–${schedule.plannedEnd} ${schedule.title}`, 'detail')] })
  }

  async addWorkEntry(input: WorkEntryRequest) {
    const day = loadDay(input.workDate)
    const longTermTitle = input.taskId?.startsWith(LONG_TERM_FOCUS_PREFIX) ? focusTarget(day, input.taskId, true).longTermTitle : null
    const task = input.taskId && !longTermTitle ? findTask(day, input.taskId) : null
    const visibility = input.reviewLevel === 'scratch' ? 'hidden' : input.reviewLevel === 'key' ? 'summary' : 'detail'
    const title = `${longTermTitle ? `长期 · ${longTermTitle}：` : task ? `${task.displayCode} · ` : ''}${input.content}`
    return commit({ ...day, timeline: [...day.timeline, timelineEvent('work_entry.created', title, visibility, `${input.entryType} · ${input.reviewLevel}`)] })
  }

  async startFocus(workDate: string, taskId: string, plannedSeconds: number) {
    const day = loadDay(workDate)
    if (day.focus) throw new Error('已有正在进行的专注')
    if (day.rest) throw new Error('请先完成或跳过当前休息')
    const { label, longTermId, longTermTitle } = focusTarget(day, taskId)
    const now = Date.now()
    const timerMode = (await this.getTimerSettings()).timerMode
    return commit({ ...day, tasks: day.tasks.map((item) => item.id === taskId && item.status === 'not_started' ? { ...item, status: 'in_progress' } : item), focus: { id: id(), taskId, longTermId, longTermTitle, status: 'running', plannedSeconds, remainingSeconds: plannedSeconds, targetEndAt: timerMode === 'countdown' ? new Date(now + plannedSeconds * 1000).toISOString() : null, startedAt: new Date(now).toISOString(), timerMode: timerMode === 'countUp' ? 'count_up' : 'countdown', elapsedSeconds: 0, runningStartedAt: timerMode === 'countUp' ? new Date(now).toISOString() : null }, timeline: [...day.timeline, timelineEvent('focus.started', `开始一轮工作，任务内容：${label}`)] })
  }

  async pauseFocus(workDate: string, reason: string) {
    const pauseReason = reason.trim()
    if (!pauseReason) throw new Error('请填写暂停原因')
    const day = loadDay(workDate)
    if (!day.focus || day.focus.status !== 'running') throw new Error('当前没有可暂停的专注')
    const remaining = remainingSeconds(day.focus)
    const elapsedSeconds = day.focus.timerMode === 'count_up' ? day.focus.elapsedSeconds + (day.focus.runningStartedAt ? Math.max(0, Math.floor((Date.now() - new Date(day.focus.runningStartedAt).getTime()) / 1000)) : 0) : day.focus.elapsedSeconds
    return commit({ ...day, focus: { ...day.focus, status: 'paused', remainingSeconds: remaining, targetEndAt: null, elapsedSeconds, runningStartedAt: null }, timeline: [...day.timeline, timelineEvent('focus.paused', `暂停本轮工作：${pauseReason}`, 'detail', day.focus.timerMode === 'count_up' ? `已专注${Math.ceil(elapsedSeconds / 60)}分钟` : `剩余${Math.ceil(remaining / 60)}分钟`)] })
  }

  async resumeFocus(workDate: string) {
    const day = loadDay(workDate)
    if (!day.focus || day.focus.status !== 'paused') throw new Error('当前没有已暂停的专注')
    return commit({ ...day, focus: { ...day.focus, status: 'running', runningStartedAt: day.focus.timerMode === 'count_up' ? new Date().toISOString() : day.focus.runningStartedAt, targetEndAt: day.focus.timerMode === 'countdown' ? new Date(Date.now() + day.focus.remainingSeconds * 1000).toISOString() : null }, timeline: [...day.timeline, timelineEvent('focus.resumed', '继续本轮工作', 'detail')] })
  }

  async switchFocus(workDate: string, taskId: string) {
    const day = loadDay(workDate)
    if (!day.focus) throw new Error('当前没有进行中的专注')
    if (day.focus.taskId === taskId) return day
    const old = focusTarget(day, day.focus.taskId, true)
    const { label, longTermId, longTermTitle } = focusTarget(day, taskId)
    return commit({ ...day, focus: { ...day.focus, taskId, longTermId, longTermTitle }, timeline: [...day.timeline, timelineEvent('focus.task_switched', `本轮工作由${old.label}切换至${label}`)] })
  }

  async completeFocus(workDate: string, reason: 'elapsed' | 'early_complete' | 'abandoned') {
    const day = loadDay(workDate)
    if (!day.focus) return day
    const actual = day.focus.timerMode === 'count_up' ? elapsedFocusSeconds(day.focus) : Math.max(0, day.focus.plannedSeconds - remainingSeconds(day.focus))
    const minutes = Math.max(1, Math.round(actual / 60))
    const title = reason === 'abandoned' ? `放弃本轮工作，已进行${minutes}分钟` : `完成一轮工作，共${minutes}分钟`
    const settings = await this.getTimerSettings()
    const completed = day.timeline.filter((event) => event.type !== 'focus.abandoned' && event.type.startsWith('focus.') && ['focus.elapsed', 'focus.early_complete'].includes(event.type)).length + 1
    const long = completed % settings.longBreakInterval === 0
    const restMinutes = long ? settings.longBreakMinutes : settings.shortBreakMinutes
    const rest = reason !== 'abandoned' && settings.autoStartBreak ? {
      id: id(), restKind: long ? 'long' as const : 'short' as const, status: 'running' as const,
      plannedSeconds: restMinutes * 60, remainingSeconds: restMinutes * 60,
      targetEndAt: new Date(Date.now() + restMinutes * 60_000).toISOString(), startedAt: new Date().toISOString(),
    } : null
    return commit({ ...day, focus: null, rest, timeline: [...day.timeline, timelineEvent(`focus.${reason}`, title)] })
  }

  async pauseRest(workDate: string) {
    const day = loadDay(workDate)
    if (!day.rest || day.rest.status !== 'running') throw new Error('当前没有可暂停的休息')
    const remaining = remainingSeconds(day.rest)
    return commit({ ...day, rest: { ...day.rest, status: 'paused', remainingSeconds: remaining, targetEndAt: null } })
  }

  async resumeRest(workDate: string) {
    const day = loadDay(workDate)
    if (!day.rest || day.rest.status !== 'paused') throw new Error('当前没有已暂停的休息')
    return commit({ ...day, rest: { ...day.rest, status: 'running', targetEndAt: new Date(Date.now() + day.rest.remainingSeconds * 1000).toISOString() } })
  }

  async completeRest(workDate: string) {
    const day = loadDay(workDate)
    if (!day.rest) throw new Error('当前没有进行中的休息')
    return commit({ ...day, rest: null })
  }

  async skipRest(workDate: string) { return this.completeRest(workDate) }

  async getTimerSettings(): Promise<TimerSettings> {
    const raw = localStorage.getItem('worklog.timer.settings')
    return raw ? { timerMode: 'countdown', ...JSON.parse(raw) } as TimerSettings : { workMinutes: 25, shortBreakMinutes: 5, longBreakMinutes: 15, longBreakInterval: 4, autoStartBreak: true, timerMode: 'countdown' }
  }

  async saveTimerSettings(settings: TimerSettings) {
    localStorage.setItem('worklog.timer.settings', JSON.stringify(settings))
    return settings
  }

  async previewEndOfDay(workDate: string): Promise<EndOfDayPreview> {
    const day = loadDay(workDate)
    return {
      workDate,
      nextWorkDate: nextDate(workDate),
      totalCount: day.tasks.length,
      completedCount: day.tasks.filter((task) => task.status === 'completed').length,
      waitingCount: day.tasks.filter((task) => task.status === 'waiting').length,
      blockedCount: day.tasks.filter((task) => task.status === 'blocked').length,
      candidates: day.tasks.filter((task) => isCarryCandidate(task.status)).map((task) => ({
        instanceId: task.id, permanentTaskId: task.permanentTaskId, parentId: task.parentId,
        displayCode: task.displayCode, title: task.title, status: task.status,
        importance: task.importance, urgency: task.urgency,
      })),
      alreadyClosed: day.timeline.some((event) => event.type === 'day.closed'),
    }
  }

  async closeDay(input: CloseDayRequest): Promise<CloseDayResult> {
    const source = loadDay(input.workDate)
    if (source.focus) throw new Error('请先结束或放弃当前专注，再进行日终收尾')
    if (source.timeline.some((event) => event.type === 'day.closed')) throw new Error('今天已经完成日终收尾，不能重复顺延')
    if (nextDate(input.workDate) !== input.nextWorkDate) throw new Error('顺延目标必须是紧接着的下一自然日')
    const eligible = new Set(source.tasks.filter((task) => isCarryCandidate(task.status)).map((task) => task.id))
    const selected = new Set(input.selectedInstanceIds)
    if ([...selected].some((id) => !eligible.has(id))) throw new Error('顺延列表包含已完成、已取消或不存在的事项')

    const next = loadDay(input.nextWorkDate)
    const carriedTasks = [...next.tasks]
    const numberedTasks = [...loadStoredDay(input.nextWorkDate).tasks]
    const destination = new Map<string, string>()
    for (const task of source.tasks.filter((item) => selected.has(item.id))) {
      if (carriedTasks.some((item) => item.permanentTaskId === task.permanentTaskId)) throw new Error(`次日已经包含任务${task.displayCode}`)
      const parentId = task.parentId ? destination.get(task.parentId) ?? null : null
      const displayCode = nextDisplayCode(numberedTasks, parentId)
      const status: TaskStatus = task.status === 'waiting' || task.status === 'blocked' ? task.status : 'not_started'
      const carried: DayTask = {
        ...task, id: id(), parentId, displayCode, status,
        plannedStart: null, plannedEnd: null, createdAt: new Date().toISOString(), workload: parentId ? task.workload : null,
      }
      carriedTasks.push(carried)
      numberedTasks.push(carried)
      destination.set(task.id, carried.id)
    }
    const completed = source.tasks.filter((task) => task.status === 'completed').length
    const carriedCount = selected.size
    const skippedCount = eligible.size - carriedCount
    const sourceTasks = source.tasks.map((task): DayTask => {
      const shouldDefer = selected.has(task.id) && (task.status === 'not_started' || task.status === 'in_progress')
      return shouldDefer ? { ...task, status: 'deferred' } : task
    })
    const sourceDay = {
      ...source, tasks: sourceTasks,
      timeline: [...source.timeline, timelineEvent('day.closed', `日终收尾：完成${completed}项，顺延${carriedCount}项至${input.nextWorkDate}`)],
    }
    const nextDay = {
      ...next, tasks: carriedTasks,
      timeline: carriedCount > 0 ? [...next.timeline, timelineEvent('day.carryover_received', `从${input.workDate}顺延${carriedCount}项任务`, 'detail')] : next.timeline,
    }
    saveDay(sourceDay)
    saveDay(nextDay)
    return { sourceDay: structuredClone(sourceDay), nextDay: structuredClone(nextDay), carriedCount, skippedCount }
  }
}
