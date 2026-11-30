import type { csn, linked } from '@sap/cds'
import type { resolver } from '../../lib/typedefs'

// #368: linked definitions need not have a type (e.g. entities and services).
declare const linkedModel: linked.LinkedCSN
const model: resolver.CSN = linkedModel
const namespace: csn.CSN['namespace'] = model.namespace
void namespace

const entity: resolver.EntityCSN = {
    name: 'Example', kind: 'entity',
    elements: { ID: { name: 'ID', type: 'cds.Integer', key: true, _targetEntity: 'Example' } }
}
const parameter: resolver.EntityCSN = { name: 'ID', kind: 'param', type: 'cds.Integer' }
void parameter
// @ts-expect-error Typer metadata stays typed on nested definitions.
entity.elements!.ID._targetEntity = 42
// @ts-expect-error Cardinality retains the authoritative cds-types shape.
entity.cardinality = { max: 'invalid' }
// @ts-expect-error Typer does not globally augment the shared definitions.
linkedModel.definitions['Example']._targetEntity = 'Other'
