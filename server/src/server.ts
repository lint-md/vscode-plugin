import {
  TextDocuments,
  Diagnostic,
  DiagnosticSeverity,
  InitializeParams,
  DidChangeConfigurationNotification,
  Position,
  TextDocumentSyncKind,
  FileChangeType
} from 'vscode-languageserver'
import { createConnection } from 'vscode-languageserver/node'
import { TextDocument } from 'vscode-languageserver-textdocument'
import * as path from 'path'
import * as fs from 'fs'
import { fileURLToPath } from 'url'
import { lintMarkdown, RULE_SEVERITY } from '@lint-md/core'

function uriToFsPath(uri: string): string {
  if (uri.startsWith('file://')) {
    return fileURLToPath(uri)
  }
  return uri
}

let connection = createConnection()

const documents = new TextDocuments(TextDocument)

let hasConfigurationCapability = false
let hasWorkspaceFolderCapability = false

// --- mdlint.json per-workspace config cache ---
const workspaceRulesCache = new Map<string, Record<string, any>>()

function loadRulesConfigFromUri(folderUri: string): Record<string, any> {
  try {
    const filePath = path.join(uriToFsPath(folderUri), 'mdlint.json')
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf8')
      return JSON.parse(raw).rules || {}
    }
  } catch {
    // ignore parse errors
  }
  return {}
}

function clearRulesCacheForFolder(folderUri: string) {
  workspaceRulesCache.delete(folderUri)
}

function clearAllRulesCache() {
  workspaceRulesCache.clear()
}

async function getRulesConfigForDocument(docUri: string): Promise<Record<string, any>> {
  const folders = await connection.workspace.getWorkspaceFolders()
  if (!folders) return {}

  const docPath = uriToFsPath(docUri)

  // find the most specific (longest path) workspace folder containing this document
  let bestFolder: { uri: string } | undefined
  let bestLen = 0
  for (const folder of folders) {
    const folderPath = uriToFsPath(folder.uri)
    if (
      (docPath === folderPath || docPath.startsWith(folderPath + path.sep)) &&
      folderPath.length > bestLen
    ) {
      bestFolder = folder
      bestLen = folderPath.length
    }
  }

  if (!bestFolder) return {}

  const cached = workspaceRulesCache.get(bestFolder.uri)
  if (cached !== undefined) return cached

  const rules = loadRulesConfigFromUri(bestFolder.uri)
  workspaceRulesCache.set(bestFolder.uri, rules)
  return rules
}

// --- connection setup ---

connection.onInitialize((params: InitializeParams) => {
  const capabilities = params.capabilities

  hasConfigurationCapability = !!(
    capabilities.workspace && !!capabilities.workspace.configuration
  )
  hasWorkspaceFolderCapability = !!(
    capabilities.workspace && !!capabilities.workspace.workspaceFolders
  )

  return {
    capabilities: {
      textDocumentSync: TextDocumentSyncKind.Incremental,
      completionProvider: {
        resolveProvider: true
      }
    }
  }
})

connection.onInitialized(() => {
  if (hasConfigurationCapability) {
    connection.client.register(
      DidChangeConfigurationNotification.type,
      undefined
    )
  }
  if (hasWorkspaceFolderCapability) {
    connection.workspace.onDidChangeWorkspaceFolders(_event => {
      connection.console.log('Workspace folder change event received.')
      clearAllRulesCache()
      // revalidate all open documents
      documents.all().forEach(validateTextDocument)
    })
  }

  // watch mdlint.json changes
  connection.onDidChangeWatchedFiles(params => {
    for (const change of params.changes) {
      if (change.type === FileChangeType.Created || change.type === FileChangeType.Changed) {
        // find which workspace folder this file belongs to and invalidate cache
        invalidateCacheForFile(change.uri)
      } else if (change.type === FileChangeType.Deleted) {
        invalidateCacheForFile(change.uri)
      }
    }
    // revalidate all open documents with potentially new config
    documents.all().forEach(validateTextDocument)
  })
})

function invalidateCacheForFile(fileUri: string) {
  const filePath = uriToFsPath(fileUri)
  const fileName = path.basename(filePath)
  if (fileName !== 'mdlint.json') return

  const fileDir = path.dirname(filePath)
  // invalidate the workspace folder that contains this mdlint.json
  for (const [folderUri] of workspaceRulesCache) {
    const folderPath = uriToFsPath(folderUri)
    if (fileDir === folderPath || fileDir.startsWith(folderPath + path.sep)) {
      clearRulesCacheForFolder(folderUri)
    }
  }
}

// --- settings ---

interface MdlintSettings {
  maxNumberOfProblems: number
  trace: { server: string }
}

const defaultSettings: MdlintSettings = { maxNumberOfProblems: 100, trace: { server: 'off' } }
let globalSettings: MdlintSettings = defaultSettings

const documentSettings: Map<string, Thenable<MdlintSettings>> = new Map()

connection.onDidChangeConfiguration(change => {
  if (hasConfigurationCapability) {
    documentSettings.clear()
  } else {
    globalSettings = <MdlintSettings>(
      (change.settings.mdlint || defaultSettings)
    )
  }

  documents.all().forEach(validateTextDocument)
})

function getDocumentSettings(resource: string): Thenable<MdlintSettings> {
  if (!hasConfigurationCapability) {
    return Promise.resolve(globalSettings)
  }
  let result = documentSettings.get(resource)
  if (!result) {
    result = connection.workspace.getConfiguration({
      scopeUri: resource,
      section: 'mdlint'
    })
    documentSettings.set(resource, result)
  }
  return result
}

documents.onDidClose(e => {
  documentSettings.delete(e.document.uri)
})

documents.onDidChangeContent(change => {
  validateTextDocument(change.document)
})

// --- linting ---

function getSeverity(level: RULE_SEVERITY): DiagnosticSeverity | undefined {
  switch (level) {
    case 2:
      return DiagnosticSeverity.Error
    case 1:
      return DiagnosticSeverity.Warning
    default:
      return undefined
  }
}

async function validateTextDocument(textDocument: TextDocument): Promise<void> {
  const settings = await getDocumentSettings(textDocument.uri)
  const rulesConfig = await getRulesConfigForDocument(textDocument.uri)

  const text = textDocument.getText()
  const { lintResult = [] } = lintMarkdown(text, rulesConfig, false)
  const diagnostics: Diagnostic[] = []

  lintResult.forEach((item: any) => {
    const severity = getSeverity(item.severity)
    if (severity !== undefined) {
      diagnostics.push({
        severity,
        range: {
          start: Position.create(item.loc.start.line - 1, item.loc.start.column - 1),
          end: Position.create(item.loc.end.line - 1, item.loc.end.column - 1)
        },
        message: `${item.message}\n[${item.name}]`,
        source: 'mdlint'
      })
    }
  })

  connection.sendDiagnostics({
    uri: textDocument.uri,
    diagnostics: diagnostics.slice(0, settings.maxNumberOfProblems)
  })
}

documents.listen(connection)

connection.listen()
