import ts from 'typescript'
import { digest } from '../triage/classify.js'
import type { ProjectAdapter } from '../workflow/adapter.js'

type Recipe = NonNullable<ProjectAdapter['patch']>

export function sourcePatch(source: string, recipe: Recipe) {
  const file = ts.createSourceFile(recipe.file, source, ts.ScriptTarget.Latest, true)
  const targets: ts.ExpressionStatement[] = []
  const visit = (node: ts.Node) => {
    if (ts.isExpressionStatement(node) && file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 === recipe.line) {
      targets.push(node)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  if (targets.length !== 1) return
  const target = targets[0]
  const expr = target.expression
  const awaited = ts.isAwaitExpression(expr)
  const call = awaited ? expr.expression : expr
  if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) return
  const method = call.expression.name.text
  const receiver = call.expression.expression.getText(file)
  let replacement: string
  if (recipe.rule === 'missing-await' && !awaited && ['click', 'fill', 'press', 'goto'].includes(method)
      && /^(?:page|locator|page\.(?:locator|getBy\w+)\([^\n]+\))$/.test(receiver)) {
    let owner = target.parent
    while (owner && !ts.isFunctionLike(owner)) owner = owner.parent
    if (!owner || !ts.canHaveModifiers(owner) || !ts.getModifiers(owner)?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword)) return
    replacement = `await ${target.getText(file)}`
  } else if (recipe.rule === 'hard-wait' && awaited && receiver === 'page' && method === 'waitForTimeout'
      && call.arguments.length === 1 && ts.isNumericLiteral(call.arguments[0]) && recipe.readinessSelector) {
    replacement = `await page.locator(${JSON.stringify(recipe.readinessSelector)}).waitFor({ state: 'visible' })`
  } else {
    return
  }
  const start = target.getStart(file)
  const end = target.getEnd()
  const finish = file.getLineAndCharacterOfPosition(end).line + 1
  if (finish !== recipe.line) return
  const contents = source.slice(0, start) + replacement + source.slice(end)
  const line = (text: string) => text.split('\n')[recipe.line - 1]
  return {
    file: recipe.file, before: digest(source), after: digest(contents), contents,
    diff: [
      `--- a/${recipe.file}`, `+++ b/${recipe.file}`, `@@ -${recipe.line} +${recipe.line} @@`,
      `-${line(source)}`, `+${line(contents)}`, '',
    ].join('\n'),
  }
}
