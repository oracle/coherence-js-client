/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
import { PofSerializer, type PofValue } from './pof'

/** @internal Only known composite structure constrains an application's result. */
export interface ProcessorResultPlan {
  readonly children: readonly (ProcessorResultPlan | undefined)[]
  readonly optional: boolean
}
type Control = { kind: 'composite' | 'conditional' | 'priority', children: unknown[] }
type Inspect = (node: any) => Control | undefined
const invalid = () => new TypeError('Invalid composite processor result')

function jsonControl (node: any): Control | undefined {
  const type = typeof node?.['@class'] === 'string' ? node['@class'].replace(/^util\./, '') : undefined
  switch (type) {
    case 'processor.CompositeProcessor': return { kind: 'composite', children: node.processors }
    case 'processor.ConditionalProcessor': return { kind: 'conditional', children: [node.processor] }
    case 'processor.PriorityProcessor': return { kind: 'priority', children: [node.processor] }
  }
  return undefined
}

function pofControl (node: PofValue): Control | undefined {
  if (node?.type !== 'UserType') return undefined
  const field = (index: number) => node.fields.find(([i]) => i === index)?.[1]
  switch (node.typeId) {
    case 90: {
      const list = field(0)
      if (list?.type !== 'Object[]' || list.elementType !== undefined) throw invalid()
      return { kind: 'composite', children: list.value }
    }
    case 91: return { kind: 'conditional', children: [field(1)] }
    case 103: return { kind: 'priority', children: [field(10)] }
  }
  return undefined
}

/** Read the final serialized request once; do not revisit mutable controls or codecs. */
export function processorResultPlan (format: string, bytes: Uint8Array): ProcessorResultPlan | undefined {
  if (format !== 'json' && format !== 'pof') return undefined
  const root = format === 'pof' ? new PofSerializer().deserialize(bytes) : JSON.parse(Buffer.from(bytes).subarray(1).toString('utf8'))
  const inspect: Inspect = format === 'pof' ? pofControl : jsonControl
  let remaining = 100000
  const build = (node: unknown, depth: number): ProcessorResultPlan | undefined => {
    if (--remaining < 0 || depth >= 64) throw new RangeError('Processor result plan limit exceeded')
    const control = inspect(node)
    if (!control) return undefined
    if (!Array.isArray(control.children) || !control.children.length) throw invalid()
    if (control.children.length > remaining) throw new RangeError('Processor result plan limit exceeded')
    const children = control.children.map(child => build(child, depth + 1))
    if (control.kind === 'composite') return { children, optional: false }
    const child = children[0]
    return child && control.kind === 'conditional' ? { ...child, optional: true } : child
  }
  return build(root, 0)
}

function validate (plan: ProcessorResultPlan, value: any,
                   inspect: (node: any) => { nil: boolean, values?: any[] }): void {
  const { nil, values } = inspect(value)
  if (plan.optional && nil) return
  if (!values || values.length !== plan.children.length) throw invalid()
  plan.children.forEach((child, i) => { if (child) validate(child, values[i], inspect) })
}

/** Validate original JSON before application result handlers can change its shape. */
export function validateProcessorJson (bytes: Uint8Array, plan: ProcessorResultPlan): void {
  if (bytes.length && bytes[0] !== 21) throw invalid()
  const value = bytes.length ? JSON.parse(Buffer.from(bytes).subarray(1).toString('utf8')) : null
  validate(plan, value, node => ({ nil: node === null, values: Array.isArray(node) ? node : undefined }))
}

/** Java CompositeProcessor returns Object[], not a collection or uniform array. */
export function validateProcessorPof (node: PofValue, plan: ProcessorResultPlan): void {
  validate(plan, node, (item: PofValue) => ({
    nil: item.type === 'null',
    values: item.type === 'Object[]' && item.elementType === undefined ? item.value : undefined
  }))
}
