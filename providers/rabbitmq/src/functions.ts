/**
 * The package's function table: by engine id, then by the name the manifest states at a function slot. RabbitMQ's one
 * engine exports rabbitread's confirmation reader (`confirmation.ts`) and the reader of its request form (`language.ts`).
 * Studio's host calls a function of the table on its server, never through the record.
 */
import { rabbitmqConfirmation } from "./confirmation";
import { readRabbitMQAgentRequest } from "./language";

export const RABBITMQ_FUNCTIONS = Object.freeze({
  rabbitmq: Object.freeze({ rabbitmqConfirmation, rabbitmqAgentRequest: readRabbitMQAgentRequest }),
});
