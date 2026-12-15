import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { repository } from '../git-changes.ts';
import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { writeJsonSync } from '../config.ts';
import type { Engine } from '../engine.ts';
import { GroupIssues, parseDraft, taskRequest, type DraftIssue, type DraftResult } from '../group-issues.ts';
import { createLinearIssue, linearDestination, type LinearBinding } from '../linear.ts';
import { tgCall } from '../telegram.ts';
import { receiveTeamFrames, teamSender } from './channel.ts';
import { TeamCommands } from './commands.ts';
import { ModelChannel, ModelPicker, modelCallback, type BotChoice, type BotModel, type ModelMenu } from './models.ts';
import { authKeys, KeyError, type TailscaleOAuth } from './auth-keys.ts';
import { TeamSync, type History } from './sync.ts';
import { ProjectChannel, ProjectError, TeamProject, repoName } from './project.ts';
import { repoNameFromUrl, type RepoCloneState } from './project-types.ts';
import { classifyCloneError, cloneRepository, detectRemoteUrl, normalizeRemoteUrl, safeTeamId } from './repos.ts';
import { TeamMembers } from './members.ts';
import { control, issueId, Quorum, receipt, replicaFor, revisionOf, type Endpoint, type Plan, type Publisher, type Replica } from './failover.ts';
import { authKey, tailAddress, TailscaleNetwork, type BrowserLogin, type TeamNetwork } from './network.ts';
import { certificate, connectPeer, generateCertificate, invitation, inviteCode, listen, peerId, secret } from './peers.ts';
import { acceptTeamFrame, routeTeamUpdate, type TeamFrame } from './routing.ts';

interface Common {
  teamId?: string;
  telegramId: number;
  username: string;
  groupId: number;
  groupName: string;
  binding?: number;
  engine: Engine;
  choice?: BotChoice;
  since: number;
  enabledAt: number;
}
interface Host extends Common {
  role: 'host';
  botToken: string;
  destination: Omit<LinearBinding, 'groupId' | 'groupName' | 'since' | 'engine'>;
  offset: number;
  oauth?: TailscaleOAuth;
  plan?: Plan;
  switchUntil?: number;
}
interface Member extends Common {
  role: 'member';
  project?: string;
  host: string;
  cert: string;
  credential: string;
  proof?: string;
  offer?: boolean;
  replica?: Replica;
  expiresAt: number;
}
interface Options {
  root: string;
  projectsRoot?: string;
  draft: DraftIssue;
  models?: (engine: Engine) => Promise<BotModel[]>;
  history?: History;
  engine?: (id: string) => Engine | undefined;
  cloneRepo?: typeof cloneRepository;
  allowed: (since: number) => boolean;
  reserved: (id: string) => boolean;
  network?: (exit: () => void) => TeamNetwork;
  telegram?: typeof tgCall;
  termMs?: number;
}
type Fields = Record<string, unknown>;
const SWITCH_MS = 10 * 60_000;
const field = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const username = (value: unknown) => typeof value === 'string' && /^\w{1,32}$/.test(value);
class TeamError extends Error {}
function engine(value: unknown): Engine {
  if (value !== 'claude' && value !== 'codex' && value !== 'gemini') throw new TeamError('Выберите движок.');
  return value;
}

interface Login {
  abort: AbortController;
  url?: string;
  done?: Promise<void>;
}

export class Team {
  private picker = new ModelPicker();
  private modelChannel = new ModelChannel();
  private menus = new TeamCommands();
  private login?: Login;
  private options: Options;
  private root: string;
  private projectsRoot: string;
  private file: string;
  private cfg?: Host | Member;
  private net?: TeamNetwork;
  private address = '';
  private lifetime = new AbortController();
  private members?: TeamMembers;
  private project?: TeamProject;
  private sync?: TeamSync;
  private channel = new ProjectChannel();
  private repoClones = new Map<string, RepoCloneState & { remoteUrl: string }>();
  private cloneQueue: Array<{ id: string; name: string; remoteUrl: string; force: boolean; sync: TeamSync }> = [];
  private cloning = false;
  private reconciling = false;
  private groups?: GroupIssues;
  private links = new Map<string, { socket: WebSocket; send: ReturnType<typeof teamSender>; endpoint?: Endpoint;
    capable: boolean; revision?: string; linked?: boolean }>();
  private quorum = new Quorum();
  private lead?: AbortController;
  private beat?: NodeJS.Timeout;
  private expiry?: NodeJS.Timeout;
  private secondary?: WebSocket;
  private connecting?: string;
  private activeSocket?: WebSocket;
  private retire?: { id: number; nonce: string; confirmed: boolean };
  private localJobs = new Map<number, { frame: TeamFrame; via?: WebSocket; sent?: WebSocket; until: number; draft?: unknown }>();
  private seen = new Map<number, number>();
  private upstream?: WebSocket;
  private pending = new Map<number, { frame: TeamFrame; nodeId: string; timer: NodeJS.Timeout }>();
  private publishing = 0;
  private ownerProof?: { value: string; expiresAt: number };
  private retry?: NodeJS.Timeout;
  private restartNetwork = false;
  private changing = false;
  private polling = false;
  private error = '';
  private candidate = '';

  constructor(options: Options) {
    this.options = options;
    this.root = join(options.root, 'data');
    this.projectsRoot = options.projectsRoot ?? join(options.root, 'teams');
    this.file = join(this.root, 'team.json');
  }

  get busy() { return !!this.login || this.changing || this.groups?.busy || this.pending.size > 0 || this.publishing > 0; }
  get botId() { return this.publisher()?.botToken.split(':')[0] ?? this.candidate; }
  get projectName() {
    const c = this.cfg;
    return c?.role === 'host' ? c.destination.project : c?.project;
  }
  private publisher() { return this.cfg?.role === 'host' ? this.cfg : this.cfg?.replica?.receiver; }
  private get term() { return this.options.termMs ?? 12_000; }
  private get managed() { return this.cfg?.role === 'host' ? !!this.cfg.plan : !!this.cfg?.replica; }
  private get leading() { return !!this.lead && (!this.managed || this.quorum.active()); }
  private get signal() { return this.lifetime.signal; }
  private get telegram() { return this.options.telegram ?? tgCall; }
  private save() { writeJsonSync(this.file, this.cfg); }
  private allowed() { return Boolean(this.cfg?.enabledAt && this.options.allowed(this.cfg.enabledAt)); }

  private switching(c: Host) { return !!c.switchUntil && c.switchUntil > Date.now(); }
  private updateMenus(c: Host) {
    this.menus.update(this.telegram, c.botToken, this.signal, c.groupId, !c.groupId || this.switching(c));
  }

  status() {
    if (this.login) return { role: null, connecting: true, loginUrl: this.login.url };
    const c = this.cfg;
    if (!c) return { role: null, error: this.error };
    const online = c.role === 'host' ? this.polling : this.upstream?.readyState === WebSocket.OPEN ||
      this.secondary?.readyState === WebSocket.OPEN || this.polling;
    const plan = c.role === 'host' ? c.plan : c.replica;
    if (c.role === 'host' && !c.telegramId && (!this.ownerProof || this.ownerProof.expiresAt <= Date.now())) {
      this.ownerProof = { value: 'owner_' + secret(), expiresAt: Date.now() + 600_000 };
    }
    const proof = c.role === 'host' ? this.ownerProof?.value : c.proof;
    return {
      role: c.role, teamId: safeTeamId(c.teamId), username: c.username, groupName: c.groupName, engine: c.engine, telegramId: c.telegramId,
      choice: c.choice, project: this.projectName,
      switchUntil: c.role === 'host' && this.switching(c) ? c.switchUntil : undefined,
      online, enabled: this.allowed(), error: this.error,
      confirm: proof ? 'https://t.me/' + c.username + '?start=' + proof : undefined,
      expiresAt: c.role === 'member' && proof ? c.expiresAt : undefined,
      offer: c.role === 'member' && !!c.offer,
      failover: plan && { backupId: plan.backupId, witnessId: plan.witnessId,
        receiving: this.polling, ready: c.role === 'host'
          ? this.quorum.active(plan.backupId) && this.quorum.active(plan.witnessId) &&
            !!this.links.get(this.members?.find(plan.witnessId)?.nodeId ?? '')?.linked
          : !!this.secondary || !!this.links.size },
      inviteTag: c.role === 'host' ? c.oauth?.tag : undefined,
      invitations: this.members?.invitations().map(({ ref, telegramId, expiresAt, keyId }) =>
        ({ ref, telegramId, expiresAt, automatic: !!keyId })),
      teamKey: c.role === 'host' ? c.destination.teamKey : undefined,
      members: this.members?.all().filter(m => m.telegramId !== c.telegramId)
        .map(m => ({ telegramId: m.telegramId, online: this.links.has(m.nodeId),
          offered: !!this.links.get(m.nodeId)?.endpoint, capable: this.links.get(m.nodeId)?.capable === true })),
    };
  }

  teamId() { return safeTeamId(this.cfg?.teamId) ?? this.sync?.key; }
  projectKey() { return this.sync?.key; }
  inProject(id: string) { return this.sync?.has(id) ?? false; }
  chatInfo(id: string): { teamName?: string; teamRepo?: { id: string; name: string } } | undefined {
    if (!this.sync?.has(id)) return undefined;
    const teamName = this.projectName || this.cfg?.groupName || undefined;
    const repoId = this.sync.repo(id);
    if (!repoId) return teamName ? { teamName } : {};
    const folder = this.sync.folder(repoId);
    const name =
      this.project?.repoName(repoId) ||
      this.sync.repoName(repoId) ||
      (folder ? basename(folder) : '') ||
      'Репозиторий';
    return {
      ...(teamName ? { teamName } : {}),
      teamRepo: { id: repoId, name },
    };
  }
  repo(id: string) { return this.sync?.repo(id); }
  folder(repo: string) { return this.sync?.folder(repo); }
  track(key: string, id: string, title: string, repo?: string, chatEngine?: Engine, customTitle = false) {
    if (this.sync && this.sync.key === key) this.sync.track(id, title, repo, chatEngine, customTitle);
  }
  changed(id: string, title?: string, customTitle = false) { this.sync?.changed(id, title, customTitle); }
  renameIfUnnamed(id: string, title: string) { return this.sync?.renameIfUnnamed(id, title) ?? false; }

  private projectsDir() {
    const id = this.teamId();
    if (!id) throw new ProjectError('Команда ещё не подключена.');
    return join(this.projectsRoot, id, 'projects');
  }

  private cloneState(id: string): RepoCloneState | undefined {
    const state = this.repoClones.get(id);
    if (!state) return undefined;
    return state.status === 'cloning'
      ? { status: 'cloning' }
      : { status: 'error', error: state.error, needsGitHub: state.needsGitHub };
  }

  private notifyReposChanged() {
    if (this.cfg?.role !== 'host') return;
    for (const link of this.links.values()) {
      if (link.capable) control(link.socket, { op: 'reposChanged' });
    }
  }

  private syncRepos(repos: Array<{ id: string; name: string; remoteUrl?: string | null }>) {
    const sync = this.sync;
    if (!sync || this.signal.aborted) return;
    sync.rememberRepos(repos);
    const ids = new Set(repos.map(r => r.id));
    for (const id of [...this.repoClones.keys()]) if (!ids.has(id)) this.repoClones.delete(id);
    for (const repo of repos) {
      if (!repo.remoteUrl) continue;
      if (sync.folder(repo.id)) {
        if (this.repoClones.get(repo.id)?.status !== 'cloning') this.repoClones.delete(repo.id);
        continue;
      }
      const prev = this.repoClones.get(repo.id);
      if (prev?.status === 'cloning') continue;
      if (prev?.status === 'error' && prev.remoteUrl === repo.remoteUrl) continue;
      this.enqueueClone(repo.id, repo.name, repo.remoteUrl, false);
    }
  }

  private enqueueClone(id: string, name: string, remoteUrl: string, force: boolean) {
    const sync = this.sync;
    if (!sync || this.signal.aborted) return;
    const current = this.repoClones.get(id);
    if (current?.status === 'cloning') return;
    this.repoClones.set(id, { status: 'cloning', remoteUrl });
    this.cloneQueue = this.cloneQueue.filter(item => item.id !== id);
    this.cloneQueue.push({ id, name, remoteUrl, force, sync });
    void this.drainClones();
  }

  private async drainClones() {
    if (this.cloning || this.signal.aborted) return;
    this.cloning = true;
    try {
      while (this.cloneQueue.length && !this.signal.aborted) {
        const job = this.cloneQueue.shift()!;
        if (this.sync !== job.sync) {
          this.repoClones.delete(job.id);
          continue;
        }
        if (!job.force && job.sync.folder(job.id)) {
          this.repoClones.delete(job.id);
          continue;
        }
        try {
          const targetDir = this.projectsDir();
          const runClone = this.options.cloneRepo ?? cloneRepository;
          const cwd = await runClone(job.remoteUrl, targetDir, { id: job.id, name: job.name }, this.signal);
          if (this.signal.aborted || this.sync !== job.sync) continue;
          if (job.force || !job.sync.folder(job.id)) job.sync.bind(job.id, cwd);
          this.repoClones.delete(job.id);
        } catch (err) {
          if (this.signal.aborted || this.sync !== job.sync) continue;
          const classified = classifyCloneError(err, job.remoteUrl);
          this.repoClones.set(job.id, {
            status: 'error',
            error: classified.message,
            needsGitHub: classified.needsGitHub,
            remoteUrl: job.remoteUrl,
          });
        }
      }
    } finally {
      this.cloning = false;
      if (this.cloneQueue.length && !this.signal.aborted) void this.drainClones();
    }
  }

  private async reconcileRepos() {
    if (this.reconciling || this.signal.aborted) return;
    const c = this.cfg;
    const sync = this.sync;
    if (!c?.groupId || !c.telegramId || (c.role === 'member' && c.proof) || !sync) return;
    if (c.role === 'member' && !this.upstream) return;
    this.reconciling = true;
    try {
      const listed = await this.shared({ action: 'list' });
      if (this.signal.aborted || this.sync !== sync) return;
      const repos = (listed.repos ?? []) as Array<{ id: string; name: string; remoteUrl?: string | null }>;
      for (const repo of repos) {
        if (repo.remoteUrl) continue;
        const localCwd = sync.folder(repo.id);
        if (!localCwd) continue;
        const detected = await detectRemoteUrl(localCwd);
        if (!detected || this.signal.aborted || this.sync !== sync) continue;
        await this.shared({ action: 'setRepoUrl', id: repo.id, remoteUrl: detected }).catch(() => {});
      }
    } catch {
      // Transient disconnect: will reconcile again on reconnect or next list poll.
    } finally {
      this.reconciling = false;
    }
  }

  // Called only by the local web session. Never send or accept a filesystem path over a peer link.
  async bindRepository(body: Fields) {
    const sync = this.sync;
    if (!sync || body.projectKey !== sync.key) throw new ProjectError('Откройте проект команды заново.');
    const path = field(body.cwd);
    const explicitUrl = field(body.remoteUrl) ? normalizeRemoteUrl(body.remoteUrl) : null;

    if (path) {
      if (!isAbsolute(path)) throw new ProjectError('Укажите полный путь к локальной копии репозитория.');
      const cwd = await repository(path).catch(() => null);
      if (!cwd) throw new ProjectError('Выберите существующую папку с Git-репозиторием на этом сервере.');
      const detectedUrl = explicitUrl ?? await detectRemoteUrl(cwd);
      if (this.sync !== sync) throw new ProjectError('Команда изменилась.');
      let repo: { id: string; name: string; remoteUrl?: string | null } | undefined;
      if (body.id) {
        repo = (await this.shared({ action: 'list' })).repos?.find((r: { id: string }) => r.id === body.id);
        if (repo && detectedUrl && (!repo.remoteUrl || (explicitUrl && this.cfg?.role === 'host'))) {
          const updated = await this.shared({ action: 'setRepoUrl', id: repo.id, remoteUrl: detectedUrl }).catch(() => null);
          if (updated?.repo) repo = updated.repo;
        }
      } else {
        repo = (await this.shared({ action: 'addRepo', name: repoName(body.name), remoteUrl: detectedUrl })).repo;
      }
      if (!repo || typeof repo.id !== 'string' || !/^[0-9a-f-]{36}$/.test(repo.id)) throw new ProjectError('Обновите список репозиториев.');
      sync.rememberRepos([repo]);
      sync.bind(repo.id, cwd);
      this.repoClones.delete(repo.id);
      return { id: repo.id, name: repo.name, remoteUrl: repo.remoteUrl ?? null, cwd };
    }

    if (!explicitUrl) throw new ProjectError('Укажите ссылку на Git-репозиторий или выберите локальную папку.');
    let repo: { id: string; name: string; remoteUrl?: string | null } | undefined;
    if (body.id) {
      repo = (await this.shared({ action: 'setRepoUrl', id: body.id, remoteUrl: explicitUrl })).repo;
    } else {
      const inferred = field(body.name) || repoNameFromUrl(explicitUrl);
      repo = (await this.shared({ action: 'addRepo', name: repoName(inferred), remoteUrl: explicitUrl })).repo;
    }
    if (!repo || typeof repo.id !== 'string' || !/^[0-9a-f-]{36}$/.test(repo.id)) throw new ProjectError('Обновите список репозиториев.');
    if (this.sync !== sync) throw new ProjectError('Команда изменилась.');
    sync.rememberRepos([repo]);
    const existingCwd = sync.folder(repo.id);
    if (!existingCwd && repo.remoteUrl) {
      this.enqueueClone(repo.id, repo.name, repo.remoteUrl, false);
    }
    return {
      id: repo.id,
      name: repo.name,
      remoteUrl: repo.remoteUrl ?? null,
      cwd: existingCwd,
      clone: this.cloneState(repo.id),
    };
  }

  async cloneRepositoryAction(body: Fields) {
    const sync = this.sync;
    if (!sync || body.projectKey !== sync.key) throw new ProjectError('Откройте проект команды заново.');
    const id = field(body.id);
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new ProjectError('Обновите список репозиториев.');
    const listed = await this.shared({ action: 'list' });
    const repo = (listed.repos ?? []).find((r: { id: string }) => r.id === id) as
      { id: string; name: string; remoteUrl?: string | null } | undefined;
    if (!repo) throw new ProjectError('Репозиторий не найден в команде.');
    if (!repo.remoteUrl) throw new ProjectError('У этого репозитория не указана ссылка Git.');
    if (this.sync !== sync) throw new ProjectError('Команда изменилась.');
    this.enqueueClone(repo.id, repo.name, repo.remoteUrl, true);
    return {
      id: repo.id,
      name: repo.name,
      remoteUrl: repo.remoteUrl,
      cwd: sync.folder(repo.id),
      clone: this.cloneState(repo.id),
    };
  }

  async shared(body: Fields) {
    const c = this.cfg;
    if (!c?.groupId || !c.telegramId || (c.role === 'member' && c.proof)) throw new ProjectError('Подключите командного бота в настройках Telegram.');
    const sync = this.sync;
    let result: any;
    if (c.role === 'host' && this.project) {
      result = this.project.run(c.telegramId, c.telegramId, body);
      if (result?.updated) this.notifyReposChanged();
    } else {
      if (c.role !== 'member' || !this.upstream) throw new ProjectError('Сервер создателя проекта сейчас недоступен.');
      // Never pass credentials, local session identifiers or unknown fields through the relay.
      const { action, id, title, messages, repo, engine: chatEngine, name, remoteUrl } = body;
      result = await this.channel.request(this.upstream, { action, id, title, repo, engine: chatEngine, name, remoteUrl,
        ...(action === 'search' ? { q: body.q, whole: body.whole === true, cursor: body.cursor } : {}),
        messages: action === 'sync' && Array.isArray(messages)
          ? messages.map(({ role, text }) => ({ role, text })) : undefined });
    }
    if (sync !== this.sync || this.cfg !== c) throw new ProjectError('Команда изменилась.');
    if (result.deleted && typeof body.id === 'string') sync?.detach(body.id);
    if (result.chats) {
      const rawRepos = (result.repos ?? []) as Array<{ id: string; name: string; remoteUrl?: string | null }>;
      this.syncRepos(rawRepos);
      result.repos = rawRepos.map(({ id, name, remoteUrl }) => ({
        id, name, remoteUrl: remoteUrl ?? null, cwd: sync?.folder(id), clone: this.cloneState(id),
      }));
      for (const chat of result.chats) if (chat.author === c.telegramId) {
        chat.localId = sync?.local(chat.id);
        if (!chat.engine && chat.localId) chat.engine = sync?.engine(chat.localId) ?? this.options.engine?.(chat.localId) ?? null;
      }
    }
    if (result.chat && result.chat.author === c.telegramId && !result.chat.engine) {
      const localId = sync?.local(result.chat.id);
      if (localId) result.chat.engine = sync?.engine(localId) ?? this.options.engine?.(localId) ?? null;
    }
    return { ...result, name: this.projectName || c.groupName, teamId: this.teamId(), me: c.telegramId, owner: c.role === 'host',
      projectKey: sync?.key, delayed: sync?.delayed };
  }

  async change(action: string, body: Fields = {}) {
    if (this.changing) throw new TeamError('Дождитесь завершения предыдущего действия.');
    this.changing = true;
    try {
      if (this.login) {
        if (action !== 'cancelLogin') throw new TeamError('Завершите или отмените вход в Tailscale.');
        const login = this.login;
        login.abort.abort();
        await login.done;
        return this.status();
      }
      if (action === 'leave') {
        if (this.cfg?.role === 'host' && this.cfg.plan) await this.disarm(this.cfg);
        const revoked = await this.cancelAutomatic();
        await this.close(true);
        this.cfg = undefined;
        this.error = revoked ? '' : 'Команда отключена. Проверьте неиспользованные ключи в панели Tailscale.';
      } else if (action === 'create' || action === 'join') {
        if (this.cfg || existsSync(this.file)) throw new TeamError('Команда уже настроена.');
        mkdirSync(this.root, { recursive: true, mode: 0o700 });
        try {
          if (action === 'create') await this.create(body);
          else await this.join(body);
        } catch (e) {
          await this.close(true);
          this.cfg = undefined;
          if (e instanceof TeamError) throw e;
          throw new TeamError('Не удалось подключиться. Проверьте Linux, ключ Tailscale и доступность команды.');
        } finally { if (!this.login) this.candidate = ''; }
      } else if (action === 'offer' && this.cfg?.role === 'member' && !this.cfg.proof) {
        if (this.cfg.replica?.receiver) throw new TeamError('Сначала отключите резерв у создателя команды.');
        if (body.enabled === true && !existsSync(join(this.root, 'host.crt'))) {
          try { generateCertificate(this.root); } catch { throw new TeamError('Проверьте установку OpenSSL.'); }
        }
        this.cfg.offer = body.enabled === true;
        this.save();
        this.schedule(1, true);
      } else if (action === 'engine' && this.cfg) {
        const selected = engine(body.engine);
        if (selected !== this.cfg.engine) delete this.cfg.choice;
        this.cfg.engine = selected;
        this.cfg.enabledAt = body.enabled === true ? Date.now() : 0;
        this.save();
        this.worker();
      } else if (this.cfg?.role === 'host' && this.members && this.cfg.groupId) {
        if (action === 'switchGroup' || action === 'cancelSwitch') {
          const c = this.cfg;
          if (action === 'switchGroup' && !this.leading) throw new TeamError('Дождитесь подключения основного сервера к Telegram.');
          const switchUntil = action === 'switchGroup' ? Date.now() + SWITCH_MS : undefined;
          writeJsonSync(this.file, { ...c, switchUntil });
          c.switchUntil = switchUntil;
          this.updateMenus(c);
        } else if (action === 'failover') {
          const c = this.cfg;
          if (body.disable === true) await this.disarm(c);
          else {
            if (c.plan) throw new TeamError('Сначала отключите текущий резерв.');
            const backupId = Number(body.backupId);
            const witnessId = Number(body.witnessId);
            const endpoint = this.links.get(this.members.find(backupId)?.nodeId ?? '')?.endpoint;
            const witness = this.links.get(this.members.find(witnessId)?.nodeId ?? '');
            if (body.trust !== true || !endpoint || !witness?.capable || backupId === witnessId) {
              throw new TeamError('Выберите два разных подключённых сервера и подтвердите передачу ключей.');
            }
            c.plan = { ...endpoint, seed: secret(), backupId, witnessId };
            this.save();
            this.tick();
          }
        } else if (action === 'tailscale') {
          const oauth = body.disable === true ? undefined : {
            clientId: field(body.clientId), clientSecret: field(body.clientSecret), tag: field(body.tag).toLowerCase(),
          };
          if (oauth) await authKeys(oauth, this.signal);
          const revoked = await this.cancelAutomatic();
          this.signal.throwIfAborted();
          const next = { ...this.cfg, oauth };
          writeJsonSync(this.file, next);
          this.cfg.oauth = oauth;
          if (!revoked) return { ...this.status(), warning: 'Настройки сохранены. Проверьте отзыв старых ключей в Tailscale.' };
        } else {
          const id = Number(body.telegramId);
          if (!Number.isSafeInteger(id) || id <= 0 || id === this.cfg.telegramId) throw new TeamError('Укажите Telegram ID друга.');
          if (action === 'invite') return await this.invite(this.cfg, this.members, id, field(body.key));
          if (action === 'cancel') {
            const keyId = this.members.cancel(id, field(body.ref) || undefined);
            if (keyId === undefined) throw new TeamError('Приглашение уже изменилось, использовано или истекло. Проверьте список участников.');
            if (keyId) await this.revokeKey(this.cfg, keyId);
          } else if (action === 'revoke') {
            const plan = this.cfg.plan;
            if (plan && [plan.witnessId, plan.backupId].includes(id)) throw new TeamError('Перед удалением этого участника отключите резерв.');
            const member = this.members.find(id);
            const keyId = this.members.cancel(id);
            this.members.revoke(id);
            if (member) {
              this.links.get(member.nodeId)?.socket.terminate();
              this.links.delete(member.nodeId);
              this.tick();
              for (const [updateId, task] of this.pending) if (task.nodeId === member.nodeId) this.forget(updateId);
            }
            if (keyId) await this.revokeKey(this.cfg, keyId);
            if (member && plan) {
              for (let i = 0; !this.quorum.active() && i < 40; i++) await delay(100);
              if (!this.quorum.active()) return { ...this.status(), warning: 'Доступ закрыт на основном сервере. Резерв пока не подтвердил изменения. Удалите устройство в Tailscale.' };
            }
          } else throw new TeamError('Неизвестное действие.');
        }
      } else throw new TeamError('Сначала настройте команду.');
      return this.status();
    } catch (e) {
      if (e instanceof KeyError) throw new TeamError(e.message);
      throw e;
    } finally { this.changing = false; }
  }

  private async revokeKey(c: Host, id: string) {
    try {
      if (!c.oauth) throw Error();
      await (await authKeys(c.oauth, this.signal)).revoke(id);
    } catch {
      throw new TeamError('Приглашение отменено в AI-web. Проверьте отзыв ключа в панели Tailscale.');
    }
  }

  private async cancelAutomatic() {
    if (this.cfg?.role !== 'host' || !this.cfg.oauth || !this.members) return true;
    const ids = this.members.invitations().flatMap(ticket => {
      if (!ticket.keyId) return [];
      this.members!.cancel(ticket.telegramId);
      return [ticket.keyId];
    });
    if (!ids.length) return true;
    try {
      const keys = await authKeys(this.cfg.oauth, this.signal);
      const results = await Promise.allSettled(ids.map(id => keys.revoke(id)));
      return results.every(r => r.status === 'fulfilled');
    } catch { return false; }
  }

  private async invite(c: Host, members: TeamMembers, telegramId: number, manual: string) {
    if (!this.address || !this.polling) throw new TeamError('Команда пока не в сети.');
    if (members.find(telegramId)) throw new TeamError('Этот участник уже подключён.');
    const cert = certificate(this.root);
    if (!c.oauth && !authKey(manual)) throw new TeamError('Укажите одноразовый ключ Tailscale.');
    const keys = c.oauth && await authKeys(c.oauth, this.signal);
    // Telegram confirmation can arrive while the OAuth request is in flight.
    if (members.find(telegramId)) throw new TeamError('Этот участник уже подключён.');
    const old = members.cancel(telegramId);
    if (old && keys) await keys.revoke(old);
    const issued = await keys?.issue();
    try {
      this.signal.throwIfAborted();
      const { code, expiresAt, ref } = members.invite(telegramId, issued);
      return { invitation: inviteCode({ code, expiresAt, key: issued?.key ?? manual, telegramId, host: this.address, cert }),
        expiresAt, ref };
    } catch (e) {
      if (issued) await keys!.revoke(issued.id);
      throw e;
    }
  }

  private async create(body: Fields) {
    const botToken = field(body.botToken);
    const apiKey = field(body.apiKey);
    const teamKey = field(body.teamKey).toUpperCase();
    const project = field(body.project) || undefined;
    const key = field(body.key);
    const selected = engine(body.engine);
    if (!/^[1-9]\d{0,15}:[\w-]{30,128}$/.test(botToken) || (key ? !authKey(key) : body.network !== 'browser') || !teamKey || !apiKey) {
      throw new TeamError('Проверьте токен Telegram, настройки Linear и способ подключения Tailscale.');
    }
    this.candidate = botToken.split(':')[0];
    if (this.options.reserved(this.candidate)) throw new TeamError('Для команды нужен отдельный бот.');
    const me = await this.telegram(botToken, 'getMe', {}).catch(() => null);
    if (!username(me?.username) || String(me.id) !== this.candidate) throw new TeamError('Проверьте токен командного бота.');
    if (!me.can_join_groups) throw new TeamError('В @BotFather отправьте /setjoingroups, выберите бота и нажмите Enable.');
    if (!me.can_read_all_group_messages) throw new TeamError('Выключите Group Privacy в @BotFather и заново добавьте бота в группу.');
    const hook = await this.telegram(botToken, 'getWebhookInfo', {}).catch(() => null);
    if (!hook || hook.url) throw new TeamError('Нужен свободный Telegram-бот без webhook.');
    const dest = await linearDestination(apiKey, teamKey, project).catch(() => null);
    if (!dest) throw new TeamError('Проверьте ключ, команду и проект Linear.');
    try { generateCertificate(this.root); }
    catch { throw new TeamError('Не удалось создать сертификат команды. Проверьте установку OpenSSL.'); }
    const cfg: Host = { role: 'host', teamId: randomUUID(), botToken, username: me.username, destination: { apiKey, teamKey, project, ...dest },
      engine: selected, groupName: '', groupId: 0, telegramId: 0, offset: 0, since: Date.now(), enabledAt: Date.now() };
    if (key) return this.activate(cfg, key);
    this.error = '';
    const login: Login = { abort: new AbortController() };
    this.login = login;
    const signal = AbortSignal.any([login.abort.signal, AbortSignal.timeout(450_000)]);
    login.done = this.activate(cfg, undefined, { signal, show: url => { login.url = url; } })
      .catch(async () => {
        this.cfg = undefined;
        await this.close(true).catch(() => {});
        this.error = login.abort.signal.aborted ? '' : 'Не удалось подключить Tailscale. Повторите вход и проверьте одобрение устройства.';
      }).finally(() => { this.login = undefined; this.candidate = ''; });
  }

  private async activate(cfg: Host, key?: string, login?: BrowserLogin) {
    await this.startNetwork(key, login);
    login?.signal.throwIfAborted();
    if (this.options.reserved(this.candidate)) throw new TeamError('Для команды нужен отдельный бот.');
    this.cfg = cfg;
    this.save();
    await this.host(cfg);
    login?.signal.throwIfAborted();
  }

  private async join(body: Fields) {
    const selected = engine(body.engine);
    let ticket;
    try { ticket = invitation(field(body.invitation)); }
    catch { throw new TeamError('Проверьте приглашение. Оно действует 10 минут.'); }
    const { host, key, cert, telegramId, code, expiresAt } = ticket;
    const credential = secret();
    await this.startNetwork(key);
    await connectPeer(this.net!, host, cert, { credential, code, telegramId }, this.signal, (ws, reply) => {
      if (!username(reply.username) || typeof reply.proof !== 'string' || !/^team_[\w-]{32}$/.test(reply.proof) || !Number.isSafeInteger(reply.groupId) ||
          reply.groupId >= 0 || typeof reply.groupName !== 'string') throw Error();
      this.cfg = { role: 'member', teamId: safeTeamId(reply.teamId), host, cert, credential, telegramId, proof: reply.proof, expiresAt,
        username: reply.username, groupId: reply.groupId, groupName: reply.groupName.slice(0, 200), project: field(reply.project).slice(0, 200),
        engine: selected, since: Date.now(), enabledAt: Date.now() };
      this.save();
      ws.close();
    });
    this.ticks();
    this.schedule(1500);
  }

  private async startNetwork(key?: string, login?: BrowserLogin) {
    this.lifetime = new AbortController();
    this.quorum = new Quorum(this.term);
    const signal = this.signal;
    const exit = () => { if (!signal.aborted && this.cfg) this.schedule(3000, true); };
    const net = this.net = this.options.network?.(exit) ?? new TailscaleNetwork(this.options.root, exit);
    this.address = await net.start(key, login);
    this.signal.throwIfAborted();
    this.error = '';
  }

  async start() {
    if (!existsSync(this.file)) return;
    try {
      this.cfg = JSON.parse(readFileSync(this.file, 'utf8'));
      await this.resume(true);
    } catch { this.error = 'Не удалось прочитать настройки команды.'; }
  }

  private schedule(ms: number, restart = false) {
    clearTimeout(this.retry);
    // A closing WebSocket must not downgrade a pending daemon restart to a socket retry.
    this.restartNetwork ||= restart;
    this.retry = setTimeout(() => void this.resume(this.restartNetwork), ms).unref();
  }

  private async resume(restart: boolean) {
    const c = this.cfg;
    if (!c) return;
    if (this.changing) return this.schedule(1500, restart);
    this.changing = true;
    try {
      if (restart) {
        await this.close(false);
        await this.startNetwork();
        if (c.role === 'member') {
          if (c.offer) await this.listenBackup(c);
          if (c.replica?.witnessId === c.telegramId) this.quorum.recoverWitness();
          if (!c.proof) this.worker();
          this.ticks();
        }
      }
      if (c.role === 'host') await this.host(c);
      else {
        // Once the private network is up, retry only this connection. The backup must
        // continue serving while the owner is unreachable, even after a cold start.
        restart = false;
        await connectPeer(this.net!, c.host, c.cert, { credential: c.credential, telegramId: c.telegramId, protocol: 2,
          endpoint: c.offer ? { host: this.address, cert: certificate(this.root) } : undefined }, this.signal, (ws, reply) => {
          if (reply.wait && c.proof && c.expiresAt > Date.now()) {
            ws.close();
            this.schedule(2000);
            return;
          }
          if (!reply.ready || reply.username !== c.username || (reply.groupId !== c.groupId && !reply.binding)) {
            ws.close();
            this.error = 'Доступ отозван или приглашение истекло. Отключитесь и запросите новое.';
            return;
          }
          if (reply.binding) this.followGroup(c, reply);
          if (typeof reply.project === 'string') c.project = field(reply.project).slice(0, 200);
          const remoteTeamId = safeTeamId(reply.teamId);
          if (remoteTeamId) c.teamId = remoteTeamId;
          delete c.proof;
          this.save();
          this.error = '';
          this.upstream = ws;
          if (!this.groups) this.worker();
          this.workerLink(c, ws, true);
          void this.reconcileRepos();
          ws.once('close', () => {
            if (this.upstream !== ws) return;
            this.upstream = undefined;
            if (!c.replica) this.groups?.cancel();
            this.schedule(3000);
          });
        });
      }
    } catch {
      if (this.signal.aborted) return;
      this.error = c.role === 'member' && c.replica ? '' : 'Нет связи с командой. Повторяем подключение.';
      this.schedule(8000, restart);
    } finally { this.changing = false; }
  }

  private async host(c: Host) {
    if (!safeTeamId(c.teamId)) {
      c.teamId = randomUUID();
      this.save();
    }
    this.project = new TeamProject(join(this.root, 'project.sqlite'));
    const members = this.members = new TeamMembers(join(this.root, 'members.sqlite'));
    const signal = this.signal;
    await listen(this.root, this.net!, signal, (ws, hello) => {
      if (!c.groupId || !Number.isSafeInteger(hello.telegramId)) throw Error();
      const nodeId = peerId(hello.credential);
      const { groupName, groupId, username, teamId } = c;
      if (typeof hello.code === 'string') {
        const proof = members.claim(hello.code, nodeId, hello.telegramId);
        return ws.send(JSON.stringify({ proof, groupId, groupName, username, project: c.destination.project, teamId }), () => ws.close());
      }
      if (members.find(hello.telegramId)?.nodeId !== nodeId) {
        return ws.send(JSON.stringify({ wait: true }), () => ws.close());
      }
      const ep = hello.endpoint;
      const endpoint = ep && tailAddress(ep.host) && typeof ep.cert === 'string' && ep.cert.length <= 2048
        ? { host: ep.host as string, cert: ep.cert as string } : undefined;
      this.attach(ws, nodeId, hello.telegramId, hello.protocol === 2, endpoint);
      ws.send(JSON.stringify({ ready: true, groupId, groupName, username, binding: c.binding, project: c.destination.project, teamId }));
      this.tick();
    });
    signal.throwIfAborted();
    this.worker();
    this.ticks();
  }

  private worker() {
    this.picker.reset();
    this.groups?.stop();
    this.localJobs.clear();
    const c = this.cfg;
    if (!c || !c.groupId || !c.telegramId || (c.role === 'member' && c.proof)) return;
    if (!this.sync && this.options.history) {
      this.sync = new TeamSync(join(this.root, 'sync.json'), this.options.history, body => this.shared({ ...body }));
    }
    const deliver: DraftResult = (id, draft) => {
      const job = this.localJobs.get(id);
      if (job) { job.draft = draft; this.flushJobs(); }
    };
    this.groups = new GroupIssues(join(this.root, 'messages.sqlite'), {
      username: c.username, telegramId: c.telegramId, groupId: c.groupId, since: c.since, engine: c.engine,
      allowed: () => this.allowed(), draft: (engine, prompt, signal) => this.options.draft(engine, prompt, signal, c.choice), deliver,
    });
    if (c.role === 'host' && this.sync) void this.reconcileRepos();
  }

  // Only accept a move from the pinned primary, never from a backup or a Telegram frame.
  private followGroup(c: Member, msg: { groupId: number; groupName: string; binding: number }) {
    const { groupId, groupName, binding } = msg;
    if (!Number.isSafeInteger(groupId) || groupId >= 0 || !Number.isSafeInteger(binding) || binding <= 0 ||
        typeof groupName !== 'string' || !groupName || groupName.length > 200) throw Error();
    if (binding === c.binding && groupId === c.groupId) return;
    const next = { ...c, groupId, groupName, binding, since: Math.max(c.since, binding), replica: undefined };
    writeJsonSync(this.file, next);
    this.stopPolling();
    this.secondary?.terminate();
    this.secondary = undefined;
    this.connecting = undefined;
    this.activeSocket = undefined;
    for (const link of this.links.values()) link.socket.terminate();
    this.links.clear();
    this.quorum.configure('');
    Object.assign(c, next);
    this.worker();
  }

  private directory() {
    if (this.members) return this.members;
    const c = this.cfg;
    const roster = c?.role === 'member' ? c.replica?.receiver?.roster ?? [] : [];
    return { all: () => roster, find: (id: number) => roster.find(m => m.telegramId === id) };
  }

  private attach(ws: WebSocket, nodeId: string, id: number, capable: boolean, endpoint?: Endpoint) {
    this.links.get(nodeId)?.socket.terminate();
    const current = () => this.links.get(nodeId)?.socket === ws;
    const send = teamSender(ws, 5000, (key, value) => {
      if (current()) void this.publish(nodeId, key, value);
    }, msg => {
      const link = this.links.get(nodeId);
      if (!link || link.socket !== ws) return;
      const c = this.cfg;
      if (msg.op === 'modelResult') return this.modelChannel.receive(ws, msg.id, msg.menu);
      if (msg.op === 'project' && c?.role === 'host' && this.members?.find(id)?.nodeId === nodeId) {
        this.channel.receive(ws, msg, body => {
          const result = this.project!.run(id, c.telegramId, body);
          if ((result as { updated?: boolean })?.updated) {
            this.notifyReposChanged();
            void this.reconcileRepos();
          }
          return result;
        });
        return;
      }
      if (msg.op === 'retired' && this.retire && msg.nonce === this.retire.nonce &&
          c?.role === 'host' && this.retire.id === id) {
        this.retire.confirmed = true;
        return;
      }
      if (msg.op === 'result' && Number.isSafeInteger(msg.id)) {
        if (this.leading) {
          const term = this.lead;
          void this.publish(nodeId, msg.id, msg.draft, msg.frame).then(() => {
            if (current() && this.lead === term && this.seen.has(msg.id)) control(ws, { op: 'complete', id: msg.id });
          });
        }
        return;
      }
      const voter = c?.role === 'host' ? c.plan && [c.plan.backupId, c.plan.witnessId].includes(id)
        : c?.replica?.witnessId === id;
      if (msg.op === 'grant' && voter && !this.retire) {
        this.quorum.acknowledge(id, msg);
        link.linked = msg.linked === true;
        this.elect();
      }
    });
    this.links.set(nodeId, { socket: ws, send, capable, endpoint });
    ws.once('close', () => { if (current()) this.links.delete(nodeId); });
  }

  private async listenBackup(c: Member) {
    await listen(this.root, this.net!, this.signal, (ws, hello) => {
      const receiver = c.replica?.receiver;
      const peer = receiver?.roster.find(m => m.telegramId === hello.telegramId);
      if (!receiver || !peer || peer.telegramId === c.telegramId || peer.digest !== peerId(hello.credential)) throw Error();
      this.attach(ws, peer.nodeId, peer.telegramId, true);
      ws.send(JSON.stringify({ ready: true, groupId: c.groupId, username: c.username }));
    });
  }

  private workerLink(c: Member, ws: WebSocket, primary: boolean) {
    const current = () => ws === (primary ? this.upstream : this.secondary);
    receiveTeamFrames(ws, frame => {
      if (!current() || (!primary && this.activeSocket !== ws)) return Promise.resolve('ignored');
      return this.accept(frame, ws);
    }, msg => {
      if (!current()) return;
      if (msg.op === 'model' && (primary || this.activeSocket === ws) && typeof msg.id === 'string' && msg.id.length === 36) {
        void this.localMenu(msg.action).then(menu => {
          if (current()) control(ws, { op: 'modelResult', id: msg.id, menu });
        });
        return;
      }
      if (primary && msg.op === 'project') return this.channel.receive(ws, msg);
      if (primary && msg.op === 'reposChanged') { void this.reconcileRepos(); return; }
      if (primary && msg.op === 'group') return this.followGroup(c, msg);
      if (primary && msg.op === 'replica') {
        const next: Replica | undefined = msg.value ?? undefined;
        if (next?.receiver && (!c.offer || next.backupId !== c.telegramId ||
            next.receiver.groupId !== c.groupId || next.receiver.username !== c.username ||
            this.options.reserved(next.receiver.botToken.split(':')[0]))) throw Error();
        if (next?.upstream && (!tailAddress(next.upstream.host) || next.backupId === c.telegramId)) throw Error();
        if (next?.revision !== c.replica?.revision) {
          this.stopPolling();
          this.secondary?.terminate();
          this.secondary = undefined;
          this.activeSocket = undefined;
          for (const link of this.links.values()) link.socket.terminate();
          this.links.clear();
          this.quorum.configure(next?.revision ?? '');
          writeJsonSync(this.file, { ...c, replica: next });
          c.replica = next;
          this.tick();
        }
        if (msg.retire) control(ws, { op: 'retired', nonce: msg.retire });
      } else if (msg.op === 'vote' && c.replica && msg.revision === c.replica.revision) {
        const grant = primary ? this.quorum.primary()
          : c.replica.witnessId === c.telegramId && this.quorum.backup();
        if (primary) this.elect();
        if (grant) control(ws, { op: 'grant', revision: msg.revision, nonce: msg.nonce,
          linked: this.secondary?.readyState === WebSocket.OPEN });
      } else if (msg.op === 'complete') {
        if (this.localJobs.get(msg.id)?.sent === ws) this.localJobs.delete(msg.id);
      } else if (msg.op === 'active') {
        if (msg.value && (!c.replica || msg.revision === c.replica.revision)) {
          this.activeSocket = ws;
          this.flushJobs();
        } else if (this.activeSocket === ws) {
          this.activeSocket = undefined;
          for (const job of this.localJobs.values()) if (job.sent === ws) job.sent = undefined;
        }
      }
    });
    ws.once('close', () => { if (this.activeSocket === ws) this.activeSocket = undefined; });
  }

  private connectBackup(c: Member, replica: Replica) {
    const target = replica.upstream;
    if (!target || this.secondary || this.connecting || this.signal.aborted) return;
    const attempt = this.connecting = secret();
    void connectPeer(this.net!, target.host, target.cert, { credential: target.credential, telegramId: c.telegramId },
      this.signal, (ws, reply) => {
        if (this.connecting !== attempt || c.replica !== replica || !reply.ready ||
            reply.groupId !== c.groupId || reply.username !== c.username) throw Error();
        this.secondary = ws;
        this.workerLink(c, ws, false);
        ws.once('close', () => { if (this.secondary === ws) this.secondary = undefined; });
      }).catch(() => {}).finally(() => { if (this.connecting === attempt) this.connecting = undefined; });
  }

  private ticks() {
    clearInterval(this.beat);
    this.beat = setInterval(() => {
      try { this.tick(); } catch { this.stopPolling(); this.error = 'Ошибка синхронизации команды.'; }
    }, Math.floor(this.term / 6)).unref();
    this.tick();
  }

  private tick() {
    const c = this.cfg;
    if (!c || this.signal.aborted) return;
    if (c.role === 'host') this.updateMenus(c);
    const roster = this.directory().all();
    if (c.role === 'member' && c.replica?.upstream) this.connectBackup(c, c.replica);
    // Invalidate old votes on membership changes even when both voters are disconnected.
    const revision = c.role === 'host' && c.plan ? revisionOf(c.plan, roster) : '';
    if (c.role === 'host') this.quorum.configure(revision);
    for (const peer of roster) {
      const link = this.links.get(peer.nodeId);
      if (!link?.capable) continue;
      const { socket } = link;
      const id = peer.telegramId;
      if (c.role === 'host') {
        const plan = c.plan;
        if (this.retire?.id === id) {
          control(socket, { op: 'replica', value: null, retire: this.retire.nonce });
          continue;
        }
        if (link.revision !== revision) {
          const value = plan && replicaFor(plan, c, roster, peer, revision);
          link.revision = revision;
          control(socket, { op: 'replica', value });
        }
        if (plan && (id === plan.backupId || id === plan.witnessId)) {
          control(socket, this.quorum.request(id));
        }
      } else if (c.replica?.receiver && id === c.replica.witnessId && this.quorum.canCampaign()) {
        this.quorum.configure(c.replica.revision);
        control(socket, this.quorum.request(id));
      }
    }
    this.elect();
    this.flushJobs();
    for (const [id, until] of this.seen) if (Date.now() >= until) this.seen.delete(id);
  }

  private elect() {
    const publisher = this.publisher();
    if (!publisher || (this.managed && !this.quorum.active()) || this.signal.aborted) {
      this.stopPolling();
      return;
    }
    if (!this.lead) {
      this.lead = new AbortController();
      void this.poll(publisher, this.lead.signal);
    }
    for (const link of this.links.values()) {
      if (link.capable) control(link.socket, { op: 'active', value: true,
        revision: this.cfg?.role === 'member' ? this.cfg.replica?.revision : link.revision });
    }
    if (this.managed) {
      clearTimeout(this.expiry);
      this.expiry = setTimeout(() => this.elect(), Math.ceil(this.quorum.remaining())).unref();
    }
  }

  private stopPolling() {
    clearTimeout(this.expiry);
    if (!this.lead) return;
    this.lead.abort();
    this.lead = undefined;
    this.polling = false;
    for (const id of this.pending.keys()) this.forget(id);
    for (const link of this.links.values()) if (link.capable) control(link.socket, { op: 'active', value: false });
  }

  private async disarm(c: Host) {
    if (!c.plan) return;
    const backup = this.members?.find(c.plan.backupId);
    const witness = this.members?.find(c.plan.witnessId);
    const target = backup && this.links.has(backup.nodeId) ? backup : witness;
    if (!target || !this.links.has(target.nodeId)) throw new TeamError('Для отключения нужен резервный сервер или голос третьего сервера.');
    const request = { id: target.telegramId, nonce: secret(), confirmed: false };
    this.retire = request;
    try {
      this.tick();
      for (let i = 0; !request.confirmed && i < 50; i++) await delay(100);
      if (!request.confirmed) {
        const link = this.links.get(target.nodeId);
        if (link) link.revision = undefined;
        throw new TeamError('Сервер не подтвердил отключение. Повторите после восстановления связи.');
      }
      // If the backup is partitioned, fence it at the witness, then drain any outstanding lease.
      if (target === witness) await delay(this.term, undefined, { signal: this.signal });
      this.signal.throwIfAborted();
    } finally { this.retire = undefined; }
    delete c.plan;
    this.save();
    this.quorum.configure('');
    this.tick();
  }

  private accept(frame: TeamFrame, via?: WebSocket) {
    if (taskRequest(frame?.text) && frame.senderId === this.cfg?.telegramId && !this.localJobs.has(frame.updateId)) {
      this.localJobs.set(frame.updateId, { frame, via, until: Date.now() + 240_000 });
    }
    return acceptTeamFrame(this.cfg!, this.cfg!, this.groups!, frame);
  }

  private flushJobs() {
    for (const [id, job] of this.localJobs) {
      if (Date.now() >= job.until) { this.localJobs.delete(id); continue; }
      if (job.draft === undefined) continue;
      const socket = job.frame.receipt ? this.activeSocket : job.via;
      if (this.leading) {
        const self = this.directory().find(this.cfg!.telegramId);
        if (!self) continue;
        this.localJobs.delete(id);
        void this.publish(self.nodeId, id, job.draft, job.frame);
      } else if (socket?.readyState === WebSocket.OPEN && job.sent !== socket) {
        if (job.frame.receipt) {
          job.sent = socket;
          control(socket, { op: 'result', id, draft: job.draft, frame: job.frame });
        } else {
          this.localJobs.delete(id);
          socket.send(JSON.stringify({ type: 'draft', id, draft: job.draft }));
        }
      }
    }
  }

  private async poll(c: Publisher, signal: AbortSignal) {
    // Telegram retains unconfirmed updates. A new receiver resumes from Telegram's queue.
    let offset = 'offset' in c ? Number(c.offset) : 0;
    while (!signal.aborted) {
      if (!this.leading) return this.stopPolling();
      try {
        if (this.options.reserved(this.botId)) throw Error();
        this.polling = true;
        const batch = await this.telegram(c.botToken, 'getUpdates', {
          offset, timeout: 25, allowed_updates: ['message', 'callback_query'],
        }, 35_000, signal);
        if (signal.aborted) return;
        if (!this.leading) return this.stopPolling();
        this.error = '';
        for (const update of batch) {
          if (signal.aborted) return;
          if (!this.leading) return this.stopPolling();
          if (!Number.isSafeInteger(update.update_id) || update.update_id < offset) continue;
          await this.receive(c, update);
          signal.throwIfAborted();
          offset = update.update_id + 1;
          if (this.cfg?.role === 'host') { this.cfg.offset = offset; this.save(); }
        }
      } catch {
        if (signal.aborted) return;
        this.polling = false;
        this.error = 'Не удалось получить сообщения. Убедитесь, что этого бота использует только одна команда.';
        await delay(5000, undefined, { signal }).catch(() => {});
      }
    }
  }

  private async localMenu(action?: string): Promise<ModelMenu> {
    const c = this.cfg;
    if (!c || !this.allowed() || (c.role === 'member' && c.proof)) {
      return { text: 'Сначала разрешите запуск агента для Linear в настройках AI-web.' };
    }
    if (action !== undefined && (typeof action !== 'string' || !modelCallback.test(action))) return { text: 'Повторите /model.' };
    try {
      return await this.picker.show(c.engine, c.choice ?? {}, () => this.options.models?.(c.engine) ?? Promise.resolve([]),
        choice => {
          if (this.cfg !== c || this.changing || !this.allowed()) throw Error();
          writeJsonSync(this.file, { ...c, choice });
          c.choice = choice;
        }, action);
    } catch { return { text: 'Проверьте доступ к агенту в AI-web и повторите /model.' }; }
  }

  private async modelMenu(c: Publisher, id: number, action?: string, messageId?: number, fromGroup?: boolean) {
    const member = this.directory().find(id);
    const term = this.lead;
    if (!member || !term || !this.leading) return;
    const menu = id === this.cfg?.telegramId ? await this.localMenu(action)
      : await this.modelChannel.request(this.links.get(member.nodeId)?.socket, action);
    if (this.lead !== term || !this.leading || this.directory().find(id)?.nodeId !== member.nodeId) return;
    const body = { chat_id: id, text: menu.text, reply_markup: { inline_keyboard: menu.rows ?? [] },
      link_preview_options: { is_disabled: true } };
    if (messageId) {
      await this.telegram(c.botToken, 'editMessageText', { ...body, message_id: messageId }, 10_000, term.signal);
    } else {
      try { await this.telegram(c.botToken, 'sendMessage', body, 10_000, term.signal); }
      catch {
        if (fromGroup) await this.notify(c, c.groupId, 'Откройте личку с @' + c.username + ' и отправьте /model.');
      }
    }
  }

  private async receive(c: Publisher, update: { update_id: number; message?: any; callback_query?: any }) {
    const query = update.callback_query;
    if (query && typeof query.data === 'string' && modelCallback.test(query.data)) {
      const id = query.from?.id;
      void this.telegram(c.botToken, 'answerCallbackQuery', { callback_query_id: query.id }, 5000, this.lead?.signal).catch(() => {});
      if (Number.isSafeInteger(id) && id > 0 && !query.from.is_bot && query.message?.chat?.type === 'private' &&
          query.message.chat.id === id && Number.isSafeInteger(query.message.message_id)) {
        await this.modelMenu(c, id, query.data, query.message.message_id).catch(() => {});
      }
      return;
    }
    const m = update.message;
    const id = m?.from?.id;
    const members = this.members;
    if (!m || !Number.isSafeInteger(id) || id <= 0 || m.from.is_bot || m.sender_chat || m.via_bot ||
        m.date < Math.floor(c.since / 1000)) return;
    const dm = m.chat.type === 'private' && m.chat.id === id;
    if (!m.forward_origin && (dm || (c.groupId && m.chat.id === c.groupId)) &&
        (m.text === '/model' || m.text?.toLowerCase() === '/model@' + c.username.toLowerCase() || (dm && m.text === '/start model'))) {
      void this.modelMenu(c, id, undefined, undefined, !dm).catch(() => {});
      return;
    }
    if (this.cfg?.role === 'host' && members) {
      const c = this.cfg;
      if (m.chat.type === 'private' && m.chat.id === id && !m.forward_origin) {
        if (m.text === '/start') return this.notify(c, id, 'Ваш Telegram ID для приглашения в AI-web — ' + id);
        if (!c.telegramId && this.ownerProof && Date.now() < this.ownerProof.expiresAt &&
            m.text === '/start ' + this.ownerProof.value) {
          members.registerOwner(id);
          c.telegramId = id;
          this.ownerProof = undefined;
          this.save();
          return this.notify(c, id, 'Добавьте бота в группу и отправьте /team@' + c.username);
        }
        if (members.confirm(m)) { this.tick(); return this.notify(c, id, 'Telegram подтверждён. Вернитесь в AI-web.'); }
        return;
      }
      const moving = c.switchUntil !== undefined && this.switching(c) && m.date >= Math.floor((c.switchUntil - SWITCH_MS) / 1000);
      if ((!c.groupId || moving) && c.telegramId === id && ['group', 'supergroup'].includes(m.chat.type) &&
          Number.isSafeInteger(m.chat.id) && m.chat.id < 0 && m.chat.id !== c.groupId && !m.forward_origin &&
          (m.text === '/team' || m.text?.toLowerCase() === '/team@' + c.username.toLowerCase())) {
        if (moving && (this.busy || !this.leading)) {
          return this.notify(c, m.chat.id, 'Дождитесь завершения текущей задачи или настройки и повторите команду.');
        }
        const since = Date.now();
        const group = { groupId: m.chat.id as number, groupName: String(m.chat.title || m.chat.id).slice(0, 200) };
        const next = { ...c, ...group, since, switchUntil: undefined, binding: moving ? since : undefined,
          plan: c.plan && { ...c.plan, seed: secret() } };
        writeJsonSync(this.file, next);
        Object.assign(c, next);
        this.worker();
        if (moving) {
          for (const link of this.links.values()) control(link.socket, { op: 'group', ...group, binding: since });
        }
        this.updateMenus(c);
        await this.notify(c, c.groupId, 'AI-web подключён. Обсуждение хранится на серверах команды до 24 часов. Команда /task создаёт задачу в Linear через чат агента автора.');
        // A new plan revision fences off old votes before processing further messages.
        if (moving && c.plan && this.cfg === c && !this.signal.aborted) this.tick();
        return;
      }
    } else if (m.chat.type === 'private' && m.text?.startsWith('/start')) {
      return this.notify(c, id, 'Работает резерв. Для подключения повторите /start после возвращения создателя.');
    }
    if (!c.groupId) return;
    const directory = this.directory();
    if (m.chat.id === c.groupId && !m.forward_origin &&
        (m.text === '/help' || m.text?.toLowerCase() === '/help@' + c.username.toLowerCase())) {
      return this.notify(c, c.groupId, 'Ответьте на сообщение командой /task или добавьте описание к /task@' + c.username +
        ' — например, «экспорт отчётов в PDF». Задача сразу появится в Linear. Настроить модель для своих задач — /model в личке с ботом.',
      { message_thread_id: m.is_topic_message ? m.message_thread_id : undefined });
    }
    await routeTeamUpdate(c, directory, update, async (nodeId, frame) => {
      const command = taskRequest(frame.text);
      if (command) {
        if (this.pending.has(frame.updateId) || this.seen.has(frame.updateId)) return 'ignored';
        if (this.managed) frame.receipt = receipt(c.botToken, frame);
        const timer = setTimeout(() => {
          this.forget(frame.updateId);
          void this.reply(c, frame, 'Сервер автора не вернул задачу вовремя.');
        }, 200_000).unref();
        this.pending.set(frame.updateId, { frame, nodeId, timer });
      }
      const result = nodeId === directory.find(this.cfg!.telegramId)?.nodeId
        ? await this.accept(frame).catch(() => 'unknown' as const)
        : await this.links.get(nodeId)?.send(frame) ?? 'offline';
      if (command && result === 'duplicate') this.forget(frame.updateId);
      else if (command && result !== 'accepted' && this.forget(frame.updateId)) {
        await this.reply(c, frame, result === 'offline' ? 'Сервер автора не в сети. Повторите команду после подключения.'
          : 'Не удалось подтвердить приём команды. Другой сервер её не запустит.');
      }
      return result;
    });
  }

  private forget(id: number) {
    const entry = this.pending.get(id);
    if (entry) clearTimeout(entry.timer);
    this.pending.delete(id);
    return entry;
  }

  private async publish(nodeId: string, id: number, value: unknown, original?: TeamFrame) {
    const c = this.publisher();
    if (!c || !this.leading || this.seen.has(id)) return;
    let task: { nodeId: string; frame: TeamFrame } | undefined = this.pending.get(id);
    if (!task && original && original.updateId === id && original.groupId === c.groupId &&
        original.receipt === receipt(c.botToken, original) && Math.abs(Date.now() - original.date * 1000) < 86400_000) {
      task = { nodeId, frame: original };
    }
    if (!task || task.nodeId !== nodeId || this.directory().find(task.frame.senderId)?.nodeId !== nodeId) return;
    this.forget(id);
    this.seen.set(id, Date.now() + 86400_000);
    if (value === 'context') return this.reply(c, task.frame, 'Не хватило деталей для задачи. Ответьте на сообщение из обсуждения или укажите, что сделать. Например, /task Добавить экспорт отчётов в PDF.');
    let issue;
    try { issue = parseDraft(JSON.stringify(value)); } catch { /* malformed or missing draft */ }
    if (!issue) return this.reply(c, task.frame, 'Не удалось подготовить задачу. Уточните запрос и проверьте настройки агента в AI-web.');
    this.publishing++;
    const signal = this.lead!.signal;
    try {
      const { groupId, groupName, since } = c;
      const engine = this.cfg!.engine;
      const result = await createLinearIssue({ groupId, groupName, engine, since, ...c.destination }, issue, signal, issueId(this.botId, task.frame));
      if (!signal.aborted) await this.reply(c, task.frame, 'Создана задача ' + result.identifier + '\n' + result.url);
    } catch {
      if (!signal.aborted) await this.reply(c, task.frame, 'Linear не подтвердил создание. Перед повтором проверьте доску.');
    } finally { this.publishing--; }
  }

  private reply(c: Publisher, frame: TeamFrame, text: string) {
    return this.notify(c, frame.groupId, text, { message_thread_id: frame.topicId ?? undefined,
      reply_parameters: { message_id: frame.messageId, allow_sending_without_reply: true },
      link_preview_options: { is_disabled: true } });
  }

  private async notify(c: Publisher, chat_id: number, text: string, extra = {}) {
    if (!this.leading) return;
    await this.telegram(c.botToken, 'sendMessage', { chat_id, text, ...extra }, 15_000, this.lead!.signal).catch(() => {});
  }

  async close(leave = false) {
    clearTimeout(this.retry);
    this.restartNetwork = false;
    clearInterval(this.beat);
    this.stopPolling();
    this.lifetime.abort();
    this.picker.reset();
    this.menus = new TeamCommands();
    this.activeSocket = undefined;
    this.connecting = undefined;
    this.secondary?.terminate();
    this.secondary = undefined;
    this.localJobs.clear();
    this.seen.clear();
    this.polling = false;
    this.upstream?.terminate();
    this.upstream = undefined;
    this.links.clear();
    for (const id of this.pending.keys()) this.forget(id);
    this.groups?.stop();
    this.groups = undefined;
    this.repoClones.clear();
    this.cloneQueue = [];
    this.sync?.close();
    this.sync = undefined;
    this.project?.close();
    this.project = undefined;
    this.members?.close();
    this.members = undefined;
    this.ownerProof = undefined;
    this.address = '';
    await this.net?.stop(leave);
    this.net = undefined;
    if (leave) rmSync(this.root, { recursive: true, force: true });
  }
}

export function teamRoutes(app: FastifyInstance, team: Team) {
  app.get('/api/team', async () => team.status());
  app.post('/api/team/project', async (req, reply) => {
    const body = (req.body ?? {}) as Fields;
    if (typeof body.action !== 'string' || !['list', 'read', 'search', 'archive', 'unarchive', 'delete', 'bindRepo', 'cloneRepo'].includes(body.action)) return reply.code(400).send({ error: 'Неизвестное действие.' });
    try {
      if (body.action === 'search' && (!team.projectKey() || body.projectKey !== team.projectKey())) throw new ProjectError('Откройте проект команды заново.');
      if (body.action === 'bindRepo') return await team.bindRepository(body);
      if (body.action === 'cloneRepo') return await team.cloneRepositoryAction(body);
      return await team.shared(body);
    } catch (e) {
      return reply.code(e instanceof ProjectError ? 400 : 500)
        .send({ error: e instanceof ProjectError ? e.message : 'Не удалось открыть проект.' });
    }
  });
  app.post('/api/team/:action', async (req, reply) => {
    try {
      return await team.change((req.params as { action: string }).action, (req.body ?? {}) as Fields);
    } catch (e) {
      return reply.code(e instanceof TeamError ? 400 : 500)
        .send({ error: e instanceof TeamError ? e.message : 'Не удалось изменить настройки команды.' });
    }
  });
}
