import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, FileCode2, Minus, Search, X } from 'lucide-react';
import type { CodeSymbol } from '@braidwall/shared';
import { Tool } from '../controls.tsx';
import { failureText, useMap, type MapPage } from './data.ts';
import { evidenceNames } from './model.ts';

interface Directory { directories: Map<string, Directory>; files: string[] }

function fileTree(files: CodeSymbol[], selection?: string) {
  const root: Directory = { directories:new Map(), files:[] };
  function insert(path: string) {
    let dir = root;
    const parts = path.split('/');
    parts.pop();
    for (const name of parts) {
      let child = dir.directories.get(name);
      if (!child) dir.directories.set(name, child = { directories:new Map(), files:[] });
      dir = child;
    }
    dir.files.push(path);
  }
  // A selection from another search page can precede its file page.
  let missing = !!selection;
  for (const file of files) {
    insert(file.path);
    if (file.path === selection) missing = false;
  }
  if (selection && missing) insert(selection);
  return root;
}

export function MapSearch({ value, change }: { value: string; change: (value: string) => void }) {
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey || event.isComposing ||
        document.querySelector('dialog[open], .pop-trigger[aria-expanded=true]') ||
        (event.target as Element)?.matches('input, textarea, select, [contenteditable]')) return;
      event.preventDefault();
      field.current?.focus();
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);
  return <label className="search map-search"><Search size={18} aria-hidden/>
    <input ref={field} type="search" value={value} autoComplete="off" spellCheck={false} maxLength={256}
      placeholder="搜索文件或符号" aria-label="搜索文件或符号" onChange={event => change(event.target.value)}/>
    {!value && <kbd>/</kbd>}
  </label>;
}

export function PageActions({ page, noun }: { page: MapPage; noun: string }) {
  if (page.pending) return <span role="status" className="muted">正在读取{noun}…</span>;
  if (page.error !== undefined) return <div className="map-feedback" role="alert">{failureText(page.error)}
    <button type="button" className="subtle" onClick={page.more}>重试</button></div>;
  const more = page.value?.nextOffset !== undefined;
  return <>
    {more && <button type="button" className="quiet" onClick={page.more}>
      加载更多{noun}<ChevronDown size={14} aria-hidden/></button>}
    {page.value?.edgesTruncated ? <span role="status" className="muted">部分关系未展示，请缩小范围。</span>
      : !more && page.value?.truncated && <span role="status" className="muted">仅展示部分结果，请缩小范围。</span>}
  </>;
}

interface TreeProps { directory: Directory; prefix: string; active?: string; open: (file: string) => void }

function Tree({ directory, prefix, active, open }: TreeProps) {
  const [folders, setFolders] = useState(() => new Map<string, boolean>());
  useEffect(() => {
    if (!active?.startsWith(prefix)) return;
    const name = active.slice(prefix.length).split('/', 1)[0];
    setFolders(old => old.get(name) === false ? new Map(old).set(name, true) : old);
  }, [active, prefix]);
  const selected = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    selected.current?.scrollIntoView({ block:'nearest', inline:'nearest' });
  }, [active]);
  return <div className="map-tree">
    {[...directory.directories].map(([name, child]) => {
      const path = prefix + name + '/';
      const opened = folders.get(name) ?? (!prefix || !!active?.startsWith(path));
      const Icon = opened ? ChevronDown : ChevronRight;
      return <div key={name}>
        <button type="button" title={path} aria-expanded={opened} onClick={() => {
          setFolders(new Map(folders).set(name, !opened));
        }}><Icon size={14} aria-hidden/><span className="cut">{name}</span></button>
        {opened && <Tree directory={child} prefix={path} active={active} open={open}/>}
      </div>;
    })}
    {directory.files.map(file => {
      const name = file.slice(prefix.length), ext = /\.([a-z0-9]{1,4})$/i.exec(name)?.[1];
      return <button type="button" key={file} title={file} ref={active === file ? selected : undefined}
        aria-current={active === file ? 'true' : undefined} onClick={() => open(file)}>
        {ext ? <small>{ext.toUpperCase()}</small> : <FileCode2 aria-hidden size={14}/>}<span className="cut">{name}</span>
      </button>;
    })}
  </div>;
}

interface ExplorerProps {
  base: string; revision: string; indexedAt?: number; query: string; active?: string; confirmed: boolean;
  file: (path: string) => void; symbol: (node: CodeSymbol) => void; collapse: () => void; clear: () => void;
}

function Results({ base, revision, indexedAt, query, file, symbol, view }: ExplorerProps & { view: 'symbols' | 'files' }) {
  const page = useMap(base, { view, revision, query, limit:12 }, indexedAt);
  const symbols = view === 'symbols', noun = symbols ? '符号' : '文件';
  return <section className="map-results"><h3>{noun}</h3>
    {page.value?.nodes.map(node => <button type="button" key={node.id} onClick={() => symbols ? symbol(node) : file(node.path)}>
      {symbols && <b>{node.name}</b>}<code>{node.path}{symbols && ':' + node.line}</code>
      {symbols && <small>{evidenceNames[node.evidence]}</small>}
    </button>)}
    {page.value?.nodes.length === 0 && <p className="muted">未找到匹配的{noun}</p>}
    <PageActions page={page} noun={noun}/>
  </section>;
}

export function Explorer(props: ExplorerProps) {
  const { base, revision, active, file, query } = props;
  const files = useMap(base, { view:'files', revision, limit:150 }, props.indexedAt);
  const extra = props.confirmed && files.value?.nextOffset !== undefined ? active : undefined;
  const tree = useMemo(() => files.value && fileTree(files.value.nodes, extra), [files.value, extra]);
  const [needle, setNeedle] = useState('');
  useEffect(() => {
    if (!query) { setNeedle(''); return; }
    const debounce = setTimeout(() => setNeedle(query), 200);
    return () => clearTimeout(debounce);
  }, [query]);
  return <aside className="map-files" aria-label="文件浏览器">
    <div className="map-title"><h2>{query ? '搜索结果' : '文件'}</h2>
      {query ? <Tool icon={X} size={15} label="清除代码搜索" onClick={props.clear}/>
        : <Tool icon={Minus} size={15} label="收起文件树" className="map-wide" onClick={props.collapse}/>}
    </div>
    <div className="map-list" key={query}>
      {query ? needle === query ? <><Results {...props} view="symbols"/><Results {...props} view="files"/></>
        : <p className="muted" role="status">正在搜索…</p>
        : <>{tree && <Tree directory={tree} prefix="" active={active} open={file}/>}
          {files.value?.nodes.length === 0 && <p className="muted">此版本未索引文件。</p>}
          <PageActions page={files} noun="文件"/></>}
    </div>
  </aside>;
}
