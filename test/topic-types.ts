/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { NamedTopic, Publisher, PublishOptions, PublishResult, TopicOptions, TopicPosition, Session } from '../lib'

export async function check (session: Session, options: TopicOptions) {
  const topic: NamedTopic<string> = await session.getTopic<string>('events', options)
  topic.on('destroyed', handle => { const destroyed: boolean = handle.destroyed })
  const publish: PublishOptions = { ...options, channel: 0 }
  const publisher: Publisher<string> = await topic.createPublisher(publish)
  const id: bigint = publisher.publisherId
  const result: PublishResult = await publisher.publishBatch(['one', 'two'] as const, publish)
  for (const status of result.statuses) {
    if (status.status === 'accepted') {
      const position: TopicPosition = status.position
      const page: bigint = position.page
    } else if (status.status === 'error') {
      const message: string = status.message
    } else {
      // @ts-expect-error An unreported value has no position.
      status.position
    }
  }
  await publisher.publish('three', { signal: AbortSignal.timeout(1000) })
  // @ts-expect-error The declared value type applies to every member of the batch.
  await publisher.publishBatch(['one', 2])
  await publisher.close(options)
  await topic.release()
}
