import {
  TextDocuments,
  Diagnostic,
  DiagnosticSeverity,
  InitializeParams,
  DidChangeConfigurationNotification,
  Position,
  TextDocumentSyncKind
} from 'vscode-languageserver'
import { createConnection } from 'vscode-languageserver/node'
import { TextDocument } from 'vscode-languageserver-textdocument'
import * as path from 'path'
import * as fs from 'fs'
import { lintMarkdown, RULE_SEVERITY } from '@lint-md/core'

let rulesConfig = {}
if (fs.existsSync(path.resolve('./mdlint.json'))) {
  rulesConfig = require(path.resolve('./mdlint.json')).rules
}

let connection = createConnection()

const documents = new TextDocuments(TextDocument)

let hasConfigurationCapability = false
let hasWorkspaceFolderCapability = false

connection.onInitialize((params: InitializeParams) => {
  let capabilities = params.capabilities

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
    })
  }
})

interface ExampleSettings {
  maxNumberOfProblems: number
}

const defaultSettings: ExampleSettings = { maxNumberOfProblems: 1000 }
let globalSettings: ExampleSettings = defaultSettings

const documentSettings: Map<string, Thenable<ExampleSettings>> = new Map()

connection.onDidChangeConfiguration(change => {
  if (hasConfigurationCapability) {
    documentSettings.clear()
  } else {
    globalSettings = <ExampleSettings>(
      (change.settings.languageServerExample || defaultSettings)
    )
  }

  documents.all().forEach(validateTextDocument)
})

function getDocumentSettings(resource: string): Thenable<ExampleSettings> {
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
  await getDocumentSettings(textDocument.uri)

  let text = textDocument.getText()
  const { lintResult } = lintMarkdown(text, rulesConfig, false)
  let diagnostics: Diagnostic[] = []

  lintResult.forEach((item: any) => {
    const severity = getSeverity(item.severity)
    if (severity !== undefined) {
      let diagnostic: Diagnostic = {
        severity,
        range: {
          start: Position.create(item.loc.start.line - 1, item.loc.start.column - 1),
          end: Position.create(item.loc.end.line - 1, item.loc.end.column - 1)
        },
        message: `${item.message}\n[${item.name}]`,
        source: 'mdlint'
      }
      diagnostics.push(diagnostic)
    }
  })

  connection.sendDiagnostics({ uri: textDocument.uri, diagnostics })
}

documents.listen(connection)

connection.listen()
