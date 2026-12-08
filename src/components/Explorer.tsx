import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, FileCode2, Folder, FolderOpen, FolderTree, GitCommitHorizontal, PanelRightClose } from 'lucide-react';
import type { Changeset, FileChange } from '../lib/types';
import { hasKnownCommits } from '../lib/commit-metadata';
import type { FileHistoryGroup } from '../lib/changeset-view';

interface ExplorerProps {
  changeset: Changeset;
  commitIndex: number;
  fileIndex: number;
  fileGroups?: Map<string, FileHistoryGroup>;
  onSelectFile: (commitIndex: number, fileIndex: number) => void;
  onSelectCommit: (commitIndex: number) => void;
  onClose: () => void;
}

interface FileLocation {
  file: FileChange;
  commitIndex: number;
  fileIndex: number;
  selected?: boolean;
  disabled?: boolean;
}

interface Directory {
  path: string;
  name: string;
  directories: Map<string, Directory>;
  files: FileLocation[];
}

const statusLabels: Record<FileChange['status'], string> = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
};

function nameOf(path: string) {
  return path.split('/').at(-1) || path;
}

function shortDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(date);
}

export default function Explorer({ changeset, commitIndex, fileIndex, fileGroups, onSelectFile, onSelectCommit, onClose }: ExplorerProps) {
  const knownCommits = hasKnownCommits(changeset);
  const [tab, setTab] = useState<'commits' | 'files'>(() => knownCommits ? 'commits' : 'files');
  const activeTab = knownCommits ? tab : 'files';
  const [expandedCommits, setExpandedCommits] = useState(() => new Set([commitIndex]));
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(() => new Set());
  const selectedPath = changeset.commits[commitIndex]?.files[fileIndex]?.path;

  useEffect(() => {
    setTab(hasKnownCommits(changeset) ? 'commits' : 'files');
    setExpandedCommits(new Set([commitIndex]));
    setCollapsedFolders(new Set());
  }, [changeset]);

  useEffect(() => {
    setExpandedCommits((previous) => new Set(previous).add(commitIndex));
  }, [commitIndex]);

  const { root, fileCount } = useMemo(() => {
    const locations = new Map<string, FileLocation[]>();
    if (fileGroups) {
      for (const { file, positions } of fileGroups.values()) {
        const position = positions.filter(({ ci }) => ci <= commitIndex).at(-1) ?? positions[0];
        locations.set(file.path, [{
          file,
          commitIndex: position?.ci ?? 0,
          fileIndex: position?.fi ?? 0,
          selected: positions.some(({ ci, fi }) => ci === commitIndex && fi === fileIndex),
          disabled: !position,
        }]);
      }
    } else {
      changeset.commits.forEach((commit, ci) => commit.files.forEach((file, fi) => {
        const entries = locations.get(file.path) || [];
        entries.push({ file, commitIndex: ci, fileIndex: fi });
        locations.set(file.path, entries);
      }));
    }
    const root: Directory = { path: '', name: '', directories: new Map(), files: [] };
    for (const [path, entries] of locations) {
      const location = entries.filter((entry) => entry.commitIndex <= commitIndex).at(-1) || entries[0];
      const parts = path.split('/');
      let directory = root;
      let directoryPath = '';
      for (const part of parts.slice(0, -1)) {
        directoryPath = directoryPath ? `${directoryPath}/${part}` : part;
        if (!directory.directories.has(part)) {
          directory.directories.set(part, { path: directoryPath, name: part, directories: new Map(), files: [] });
        }
        directory = directory.directories.get(part)!;
      }
      directory.files.push(location);
    }
    return { root, fileCount: locations.size };
  }, [changeset, commitIndex, fileIndex, fileGroups]);

  function toggleCommit(index: number) {
    setExpandedCommits((previous) => {
      const next = new Set(previous);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  }

  function toggleFolder(path: string) {
    setCollapsedFolders((previous) => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  function fileButton(location: FileLocation, key: string, tree = false) {
    const { file, commitIndex: ci, fileIndex: fi } = location;
    const selected = tree ? location.selected ?? selectedPath === file.path : ci === commitIndex && fi === fileIndex;
    return (
      <button
        key={key}
        type="button"
        className={`explorer-file${selected ? ' selected' : ''}`}
        disabled={location.disabled}
        onClick={() => onSelectFile(ci, fi)}
        title={file.previousPath ? `${file.previousPath} → ${file.path}` : file.path}
        aria-label={`View ${file.path}`}
        aria-current={selected ? 'true' : undefined}
      >
        <FileCode2 size={14} strokeWidth={1.5} aria-hidden="true" />
        <span className="file-name">{nameOf(file.path)}</span>
        <span className={`file-status ${file.status}`} title={file.status} aria-label={file.status}>{statusLabels[file.status]}</span>
      </button>
    );
  }

  function directoryContents(directory: Directory) {
    return (
      <>
        {[...directory.directories.values()].sort((a, b) => a.name.localeCompare(b.name)).map((child) => {
          const expanded = !collapsedFolders.has(child.path);
          return (
            <div key={child.path} className="tree-group">
              <button type="button" className="tree-folder" onClick={() => toggleFolder(child.path)} aria-expanded={expanded} title={child.path}>
                {expanded ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
                {expanded ? <FolderOpen size={14} strokeWidth={1.5} aria-hidden="true" /> : <Folder size={14} strokeWidth={1.5} aria-hidden="true" />}
                <span className="file-name">{child.name}</span>
              </button>
              {expanded && <div className="tree-children">{directoryContents(child)}</div>}
            </div>
          );
        })}
        {[...directory.files].sort((a, b) => a.file.path.localeCompare(b.file.path)).map((location) => fileButton(location, location.file.path, true))}
      </>
    );
  }

  return (
    <aside className="explorer" aria-label="Changeset explorer">
      <div className="explorer-header">
        <div className="explorer-title"><span>Explorer</span><span className="explorer-count">{fileCount}</span></div>
        <button type="button" className="icon-button" onClick={onClose} aria-label="Collapse explorer" title="Collapse explorer"><PanelRightClose size={16} strokeWidth={1.5} /></button>
      </div>
      <div className="explorer-tabs" role="tablist" aria-label="Explore changeset">
        <button id="commits-tab" type="button" role="tab" aria-selected={activeTab === 'commits'} aria-disabled={!knownCommits} aria-controls="commits-panel" disabled={!knownCommits} title={!knownCommits ? 'Commit history is unavailable for this diff' : undefined} className={`explorer-tab${activeTab === 'commits' ? ' active' : ''}`} onClick={() => setTab('commits')}><GitCommitHorizontal size={15} />Commits{knownCommits && <span>{changeset.commits.length}</span>}</button>
        <button id="files-tab" type="button" role="tab" aria-selected={activeTab === 'files'} aria-controls="files-panel" className={`explorer-tab${activeTab === 'files' ? ' active' : ''}`} onClick={() => setTab('files')}><FolderTree size={14} />Files<span>{fileCount}</span></button>
      </div>
      {activeTab === 'commits' ? (
        <div id="commits-panel" className="explorer-body" role="tabpanel" aria-labelledby="commits-tab">
          {changeset.commits.map((commit, ci) => {
            const expanded = expandedCommits.has(ci);
            const current = ci === commitIndex;
            const firstLine = commit.message.split('\n')[0];
            return (
              <div key={`${commit.id}:${ci}`} className={`commit-group${current ? ' active' : ''}`}>
                <div className={`commit-row${current ? ' selected' : ''}`}>
                  <button type="button" className="commit-chevron" onClick={() => toggleCommit(ci)} aria-expanded={expanded} aria-label={`${expanded ? 'Collapse' : 'Expand'} files in commit ${commit.hash.slice(0, 7) || ci + 1}`}>
                    {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  </button>
                  <button type="button" className="commit-label" onClick={() => onSelectCommit(ci)} title={commit.message} aria-current={current ? 'true' : undefined}>
                    <span className="commit-meta"><span className="mono">{commit.hash.slice(0, 7) || 'working'}</span><span>{commit.files.length} {commit.files.length === 1 ? 'file' : 'files'}</span></span>
                    <span className="commit-message">{firstLine || 'Untitled commit'}</span>
                    <span className="commit-author muted">{commit.author}{shortDate(commit.date) && ` · ${shortDate(commit.date)}`}</span>
                  </button>
                </div>
                {expanded && <div className="commit-files">{commit.files.map((file, fi) => fileButton({ file, commitIndex: ci, fileIndex: fi }, `${ci}:${fi}`))}</div>}
              </div>
            );
          })}
        </div>
      ) : (
        <div id="files-panel" className="explorer-body file-tree" role="tabpanel" aria-labelledby="files-tab">{directoryContents(root)}</div>
      )}
      <div className="explorer-footer">{knownCommits && <><span>{changeset.commits.length} {changeset.commits.length === 1 ? 'commit' : 'commits'}</span><span className="muted">/</span></>}<span>{fileCount} {knownCommits ? fileCount === 1 ? 'file' : 'files' : fileCount === 1 ? 'file change' : 'file changes'}</span></div>
    </aside>
  );
}
