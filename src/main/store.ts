import { DatabaseSync } from 'node:sqlite';
import type { Engine, EngineProfile, ThemeMode, ToolProfile, WorkflowRun, Workspace } from '../shared/contracts.js';

export class Store {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
    for (const table of ['workspaces', 'runs', 'tools', 'settings']) {
      this.db.exec('CREATE TABLE IF NOT EXISTS ' + table + '(id TEXT PRIMARY KEY, payload TEXT NOT NULL)');
    }
  }

  private list<T>(table: 'workspaces' | 'runs' | 'tools'): T[] {
    return this.db.prepare('SELECT payload FROM ' + table + ' ORDER BY rowid DESC').all()
      .map(row => JSON.parse(String(row.payload)) as T);
  }

  private put(table: 'workspaces' | 'runs' | 'tools' | 'settings', id: string, value: unknown): void {
    this.db.prepare('INSERT INTO ' + table + ' (id,payload) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload')
      .run(id, JSON.stringify(value));
  }

  private get<T>(table: 'workspaces' | 'runs' | 'tools' | 'settings', id: string): T | undefined {
    const row = this.db.prepare('SELECT payload FROM ' + table + ' WHERE id=?').get(id);
    return row ? JSON.parse(String(row.payload)) as T : undefined;
  }

  workspaces(): Workspace[] { return this.list('workspaces'); }
  workspace(id: string): Workspace | undefined { return this.get('workspaces', id); }
  saveWorkspace(value: Workspace): void { this.put('workspaces', value.id, value); }
  runs(): WorkflowRun[] { return this.list('runs'); }
  run(id: string): WorkflowRun | undefined { return this.get('runs', id); }
  saveRun(value: WorkflowRun): void { this.put('runs', value.id, value); }
  tools(): ToolProfile[] { return this.list('tools'); }
  tool(id: string): ToolProfile | undefined { return this.get('tools', id); }
  saveTool(value: ToolProfile): void { this.put('tools', value.id, value); }
  theme(): ThemeMode { return this.get<ThemeMode>('settings', 'theme') ?? 'system'; }
  saveTheme(value: ThemeMode): void { this.put('settings', 'theme', value); }
  engine(id: Engine): EngineProfile | undefined { return this.get<EngineProfile>('settings', 'engine-' + id); }
  saveEngine(id: Engine, value: EngineProfile): void { this.put('settings', 'engine-' + id, value); }
  setting<T>(id: string): T | undefined { return this.get<T>('settings', id); }
  saveSetting<T>(id: string, value: T): void { this.put('settings', id, value); }
  close(): void { this.db.close(); }
}
