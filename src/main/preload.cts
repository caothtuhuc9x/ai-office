import { contextBridge, ipcRenderer } from 'electron';
import type { AppState, DesktopApi, WorkflowRun } from '../shared/contracts.js';

type Calls = Omit<DesktopApi, 'subscribe' | 'subscribeRuns'>;
function call<K extends keyof Calls>(name: K): (...args: Parameters<Calls[K]>) => ReturnType<Calls[K]> {
  return (...args) => ipcRenderer.invoke('office:' + name, ...args) as ReturnType<Calls[K]>;
}

const api: DesktopApi = {
  snapshot: call('snapshot'),
  subscribe(listener) {
    const handler = (_event: Electron.IpcRendererEvent, state: AppState) => listener(state);
    ipcRenderer.on('office:changed', handler);
    return () => { ipcRenderer.removeListener('office:changed', handler); };
  },
  subscribeRuns(listener) {
    const handler = (_event: Electron.IpcRendererEvent, runs: WorkflowRun[]) => listener(runs);
    ipcRenderer.on('office:runs-changed', handler);
    return () => { ipcRenderer.removeListener('office:runs-changed', handler); };
  },
  pickPath: call('pickPath'), createWorkspace: call('createWorkspace'), openWorkspace: call('openWorkspace'),
  saveWorkflow: call('saveWorkflow'), importWorkflow: call('importWorkflow'), exportWorkflow: call('exportWorkflow'),
  setTheme: call('setTheme'), startRun: call('startRun'), cancelRun: call('cancelRun'), retryStep: call('retryStep'),
  checkEpisode: call('checkEpisode'), saveReferences: call('saveReferences'), confirmRemoteNotReceived: call('confirmRemoteNotReceived'),
  restoreRemoteResult: call('restoreRemoteResult'),
  submitInput: call('submitInput'), decide: call('decide'), sendAgentMessage: call('sendAgentMessage'),
  respondPermission: call('respondPermission'), configureEngine: call('configureEngine'), checkEngine: call('checkEngine'),
  loginEngine: call('loginEngine'), cancelCodexLogin: call('cancelCodexLogin'),
  saveConnection: call('saveConnection'), removeConnection: call('removeConnection'), checkConnection: call('checkConnection'),
  testConnection: call('testConnection'), loginConnection: call('loginConnection'), setupConnection: call('setupConnection'),
  saveTool: call('saveTool'), checkTool: call('checkTool'),
  previewArtifact: call('previewArtifact'), openArtifact: call('openArtifact'), openWorkspaceFolder: call('openWorkspaceFolder'),
  openEnvatoLink: call('openEnvatoLink'),
  openManual: call('openManual'),
};

contextBridge.exposeInMainWorld('office', api);
