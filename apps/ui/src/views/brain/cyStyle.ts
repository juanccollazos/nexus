import type cytoscape from 'cytoscape';

export const NUEVO_COLOR = '#22c55e';
export const ACTUALIZADO_COLOR = '#f59e0b';
export const SEARCH_COLOR = '#38bdf8';

/** Cytoscape stylesheet for the Company Brain graph (dark observability theme). */
export const BRAIN_STYLE: cytoscape.StylesheetJson = [
  {
    selector: 'node',
    style: {
      'background-color': 'data(color)',
      'background-opacity': 0.9,
      'border-width': 2,
      'border-color': 'data(color)',
      'border-opacity': 0.35,
      width: 'mapData(deg, 0, 12, 16, 46)',
      height: 'mapData(deg, 0, 12, 16, 46)',
      label: 'data(label)',
      color: '#a1aabd',
      'font-family': 'Inter Variable, ui-sans-serif, system-ui, sans-serif',
      'font-size': 8,
      'font-weight': 500,
      'text-valign': 'bottom',
      'text-halign': 'center',
      'text-margin-y': 4,
      'text-max-width': '110px',
      'text-wrap': 'ellipsis',
      'text-outline-color': '#06080d',
      'text-outline-width': 2,
      'text-outline-opacity': 0.9,
      'min-zoomed-font-size': 6,
      'overlay-opacity': 0,
      'transition-property': 'opacity, border-width, border-color, background-opacity',
      'transition-duration': 250,
    },
  },
  {
    selector: 'node[type = "Company"], node[type = "Project"], node[type = "Application"]',
    style: { 'font-size': 10, 'font-weight': 700, color: '#e7eaf1' },
  },
  {
    selector: 'node[type = "File"], node[type = "TestCase"]',
    style: { shape: 'round-rectangle' },
  },
  {
    // Low-level, numerous facts: label only once zoomed in (avoids an unreadable label cloud).
    selector: 'node[type = "File"], node[type = "TestCase"], node[type = "Library"]',
    style: { 'min-zoomed-font-size': 13 },
  },
  {
    selector: 'node[type = "Incident"]',
    style: { shape: 'diamond' },
  },
  {
    selector: 'node[type = "Agent"]',
    style: { shape: 'hexagon' },
  },
  {
    selector: 'node[type = "BusinessRule"], node[type = "Decision"]',
    style: { shape: 'round-tag' },
  },
  {
    selector: 'edge',
    style: {
      width: 1,
      'line-color': '#2f3a50',
      'line-opacity': 0.85,
      'curve-style': 'bezier',
      'target-arrow-shape': 'triangle',
      'target-arrow-color': '#2f3a50',
      'arrow-scale': 0.6,
      label: '',
      'font-family': 'JetBrains Mono Variable, ui-monospace, monospace',
      'font-size': 6,
      color: '#a1aabd',
      'text-rotation': 'autorotate',
      'text-background-color': '#0d1119',
      'text-background-opacity': 0.9,
      'text-background-padding': '2px',
      'text-background-shape': 'roundrectangle',
      'overlay-opacity': 0,
      'transition-property': 'opacity, line-color, width',
      'transition-duration': 250,
    },
  },
  {
    selector: 'edge.show-label, edge:selected',
    style: { label: 'data(type)', 'line-color': '#5b6a86', 'target-arrow-color': '#5b6a86', width: 1.4 },
  },
  {
    selector: 'node.hover',
    style: { 'border-opacity': 1, 'border-width': 3, color: '#e7eaf1', 'z-index': 20 },
  },
  {
    selector: 'node:selected',
    style: {
      'border-color': '#e7eaf1',
      'border-opacity': 1,
      'border-width': 3,
      color: '#ffffff',
      'font-weight': 700,
      'underlay-color': '#e7eaf1',
      'underlay-opacity': 0.12,
      'underlay-padding': 8,
      'underlay-shape': 'ellipse',
      'z-index': 30,
    },
  },
  { selector: '.faded', style: { opacity: 0.22 } },
  { selector: '.dim', style: { opacity: 0.1 } },
  {
    selector: 'node.nuevo',
    style: {
      'border-color': NUEVO_COLOR,
      'border-opacity': 1,
      'border-width': 3,
      'underlay-color': NUEVO_COLOR,
      'underlay-opacity': 0.28,
      'underlay-padding': 9,
      'underlay-shape': 'ellipse',
      color: '#bbf7d0',
      'z-index': 25,
    },
  },
  {
    selector: 'node.actualizado',
    style: {
      'border-color': ACTUALIZADO_COLOR,
      'border-opacity': 1,
      'border-width': 3,
      'underlay-color': ACTUALIZADO_COLOR,
      'underlay-opacity': 0.24,
      'underlay-padding': 8,
      'underlay-shape': 'ellipse',
      color: '#fde68a',
      'z-index': 24,
    },
  },
  {
    selector: 'edge.touched',
    style: { 'line-color': NUEVO_COLOR, 'target-arrow-color': NUEVO_COLOR, width: 1.8, 'line-opacity': 1, label: 'data(type)', color: '#bbf7d0' },
  },
  {
    selector: 'node.search-hit',
    style: {
      'underlay-color': SEARCH_COLOR,
      'underlay-opacity': 0.35,
      'underlay-padding': 12,
      'underlay-shape': 'ellipse',
      'border-color': SEARCH_COLOR,
      'border-opacity': 1,
      'border-width': 3,
    },
  },
  {
    // Nodes the user is looking at always keep their label, whatever the zoom level.
    selector: 'node.hover, node:selected, node.nuevo, node.actualizado, node.search-hit',
    style: { 'min-zoomed-font-size': 0, 'z-index': 10, color: '#e7eaf1' },
  },
];
