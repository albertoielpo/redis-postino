/**
 * 01 — Publish and subscribe (unicast).
 *
 * One subscriber and one publisher in the same process. `publish()` never throws:
 * it returns `{ success, error? }`, where `success` means that a live subscriber instance received the message.
 *
 *   npm run 01 -w examples/core
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { PostinoPublisherFactory, PostinoSubscriberFactory } from 'redis-postino';
import { exampleOptions, logger, step } from './shared.ts';

interface Greeting {
  n: number;
  text: string;
}

const options = exampleOptions('01');
const subscriber = PostinoSubscriberFactory.getInstance(options, logger);
const publisher = PostinoPublisherFactory.getInstance(options, logger);

step('Subscribe to "ex01-greetings"');
const subscribed = await subscriber.subscribe('ex01-greetings', async (message) => {
  // the subscriber is typed PostinoSubscriber<object>: narrow the payload yourself
  const greeting = message as Greeting;
  console.log(`  handler received #${greeting.n}: ${greeting.text}`);
});
console.log(`  subscribed: ${subscribed}`);

step('Publish 3 messages');
for (let n = 1; n <= 3; n += 1) {
  const result = await publisher.publish<Greeting>({ channel: 'ex01-greetings', payload: { n, text: 'hello from postino' } });
  console.log(`  publish #${n} ->`, result);
}

await sleep(200); // let the handler log the last message

step('Shutdown');
await publisher.onApplicationShutdown();
await subscriber.onApplicationShutdown();
