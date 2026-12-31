import { Processors, Filters, processor } from '../lib'

const original = Processors.nop().andThen(Processors.nop())
const extended: processor.CompositeProcessor = original.andThen(Processors.conditionalPut(Filters.always(), 99))
const nested: processor.CompositeProcessor = extended.andThen(original)
void nested

class Specialized extends processor.CompositeProcessor {
  marker = true
}
const child = new Specialized(Processors.nop()).andThen(Processors.nop())
// A new composite does not promise the original subclass's extra properties.
// @ts-expect-error
child.marker
