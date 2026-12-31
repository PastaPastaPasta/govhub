import ts from 'typescript';
import type { Plugin } from 'vite';

/** The app's routes that take no parameter, read from the `<Route>` tree in main.tsx: `about/trust`, `names`, ... */
export function staticRoutes(source: string): string[] {
  const routes = new Set<string>();
  const visit = (node: ts.Node, parent: string) => {
    let here = parent;
    const tag = ts.isJsxElement(node) ? node.openingElement : ts.isJsxSelfClosingElement(node) ? node : null;
    if (tag?.tagName.getText() === 'Route') {
      const attr = tag.attributes.properties.find((a): a is ts.JsxAttribute => ts.isJsxAttribute(a) && a.name.getText() === 'path');
      if (attr) {
        if (!attr.initializer || !ts.isStringLiteral(attr.initializer)) throw new Error(`main.tsx: a route's path must be a plain string, not ${attr.getText()}`);
        here = [parent, attr.initializer.text].filter(Boolean).join('/');
      }
      if (here && !/[:*]/.test(here)) routes.add(here);
    }
    ts.forEachChild(node, (child) => visit(child, here));
  };
  visit(ts.createSourceFile('main.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX), '');
  return [...routes];
}

/**
 * Emits index.html once more per static route (`names.html`, `about/trust.html`), so GitHub Pages answers `/names` with the app and
 * HTTP 200. Paths with a parameter (`/p/<name>`) have no file: Pages answers those with 404.html, which also loads the app.
 */
export function routePagesPlugin(source: () => string): Plugin {
  return {
    name: 'govhub-route-pages',
    apply: 'build',
    enforce: 'post',
    generateBundle(_, bundle) {
      const index = bundle['index.html'];
      if (index?.type !== 'asset') throw new Error('route pages: the build has no index.html');
      const routes = staticRoutes(source());
      if (!routes.length) throw new Error('route pages: no routes found in main.tsx');
      for (const route of routes) this.emitFile({ type: 'asset', fileName: `${route}.html`, source: index.source });
    },
  };
}
