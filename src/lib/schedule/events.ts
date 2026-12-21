/** Browser events the schedule pages record through /api/schedule/events. */
export const SCHEDULE_EVENTS = [
  // Team schedule (/call-center/schedule)
  "ui.team_schedule.range",
  "ui.team_schedule.navigate",
  "ui.team_schedule.open_line",
  "ui.team_schedule.cancel_line",
  "ui.team_schedule.error",
  // Team schedule import
  "ui.schedule_import.file_open",
  "ui.schedule_import.error",
  // Calendar links
  "ui.calendar_feed.copy",
  "ui.calendar_feed.help_open",
  "ui.calendar_feed.error",
  // Sheets tab importers (consults booked, flash history, clinic notes)
  "ui.sheet_import.file_open",
  "ui.sheet_import.error",
  // Call center → Bookings
  "ui.call_center_bookings.settings_open",
  "ui.call_center_bookings.two_way",
  "ui.call_center_bookings.error",
  // Clinic → Bookings to enter
  "ui.clinic_bookings.copy",
  "ui.clinic_bookings.error",
  // Patient → Notes → clinic notes
  "ui.clinic_notes.error",
  // Daily Flash print view
  "ui.flash_print.print",
  "ui.flash.print_open",
] as const;

export type ScheduleEvent = (typeof SCHEDULE_EVENTS)[number];
