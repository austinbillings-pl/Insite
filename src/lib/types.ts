export interface FileChange {
  path: string;
  previousPath?: string;
  language?: string;
  before: string;
  after: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  note?: string;
  stats?: { added: number; removed: number };
}

export interface ChangesetCommit {
  id: string;
  hash: string;
  message: string;
  author: string;
  date: string;
  files: FileChange[];
}

export interface Changeset {
  version: 1;
  id: string;
  title: string;
  description?: string;
  source?: {
    kind: 'demo' | 'github-pr' | 'github-commit' | 'file' | 'git';
    label: string;
    url?: string;
  };
  commits: ChangesetCommit[];
  netFiles?: FileChange[];
}

export interface ChangesetSummary {
  id: string;
  title: string;
  description?: string;
  commits: number;
  files: number;
}

export interface RecentChangesetSummary extends ChangesetSummary {
  key: string;
  openedAt: string;
  source?: Changeset['source'];
}
