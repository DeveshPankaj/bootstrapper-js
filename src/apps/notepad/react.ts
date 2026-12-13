// The platform's React (the one its ReactDOM renders with), set when the window opens.
// Every Notepad module imports this binding, so JSX (`React.createElement`) and hooks
// use that copy instead of a bundled one.
import type _React from 'react'
import type { createRoot as _createRoot } from 'react-dom/client'

export let React: typeof _React = null as unknown as typeof _React
export let createRoot: typeof _createRoot = null as unknown as typeof _createRoot

export const setReact = (react: typeof _React, root: typeof _createRoot) => {
    React = react
    createRoot = root
}
