export interface RelayBodyInput {
  readonly intent: string; readonly reason: string;
  readonly clientName: string; readonly contactPhone: string;
  readonly vehicleMake: string; readonly vehicleModel: string;
  readonly problemDescription: string; readonly preferredTimeText: string | null;
}

/** R-05 §9: the employee gets the request and its canonical reason in one SMS body. */
export function renderRelayBody(input: RelayBodyInput): string {
  const lines = [
    `Gloso intent=${input.intent} reason=${input.reason} visit_confirmed=false`,
    `name=${input.clientName}`, `contact=${input.contactPhone}`,
    `vehicle=${input.vehicleMake} ${input.vehicleModel}`, `problem=${input.problemDescription}`,
    `preferred=${input.preferredTimeText ?? 'ANY'}`,
  ];
  if (input.reason === 'CALENDAR_RECOVERY_REQUIRED') lines.push('manual calendar check required');
  if (input.intent === 'RESCHEDULE_REQUEST' || input.intent === 'CANCEL_REQUEST')
    lines.push('no change performed; no OTP');
  return lines.join('\n');
}
