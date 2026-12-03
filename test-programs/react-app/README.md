# react-app fixture

A small React app used to exercise minicode's React indexing: component
detection (function, arrow, `memo`, `forwardRef`, class), custom hooks,
contexts (`<Ctx.Provider>`, React 19 `<Ctx>`, `useContext`, `use`), and
`renders` / `uses_hook` / `provides` / `consumes` edges.

It is never built or run; dependencies are intentionally not installed.
Try it in the web UI with:

```bash
cd test-programs/react-app
minicode serve
```

Then open the graph pane and press **React**.
