/**
 * Ambient type augmentation.
 *
 * Fastify plugins declare their request/reply decorators through module
 * augmentation. Importing them here (once) makes `reply.setCookie`,
 * `request.cookies` and the websocket route options available to every route
 * module without each one importing the plugin itself.
 */

import '@fastify/cookie';
import '@fastify/websocket';

export {};
