/* One daemon launch, one anonymous Job. This mode does not use ConPTY.
 * Only the helper owns the Job handle. The CLI inherits the daemon's three
 * standard streams verbatim, not the duplex fd 3 or the pending ticket.
 *
 * ready -> G authorizes creation; started PID -> R authorizes execution.
 * S, control loss or daemon death withdraw either grant. Direct process
 * exit is not Job settlement: descendants may still be doing useful work.
 */
#include <errno.h>
#include <io.h>

#define JOB_HANDSHAKE_MS 30000u
#define JOB_POLL_MS 25u

static int probe_run_job(void) {
  static const char marker[] = "claudexor-run-job-v1\t" CLAUDEXOR_CONPTY_ARCH "\n";
  return write_all(GetStdHandle(STD_OUTPUT_HANDLE), marker, sizeof(marker) - 1)
             ? HELPER_EXIT_OK
             : HELPER_EXIT_TRANSPORT_FAILED;
}

static BOOL job_report(HANDLE pipe, const char *event, DWORD number) {
  char frame[48];
  int length = snprintf(frame, sizeof(frame), "%s %lu\n", event, number);
  return length > 0 && (size_t)length < sizeof(frame) &&
         write_all(pipe, frame, (DWORD)length);
}

/* A missing fd on a malformed invocation must not trigger the CRT's fatal
 * invalid-parameter handler or diagnostics on a vendor stream. */
static void __cdecl job_invalid_fd(const wchar_t *expression, const wchar_t *function,
                                   const wchar_t *file, unsigned line, uintptr_t context) {
  (void)expression;
  (void)function;
  (void)file;
  (void)line;
  (void)context;
}

static BOOL job_absolute_path(const wchar_t *path) {
  return (path[0] == L'\\' && path[1] == L'\\') ||
         (path[0] != 0 && path[1] == L':' && (path[2] == L'\\' || path[2] == L'/'));
}

/* libuv gives the child a synchronous pipe. There is only one reader, so
 * ReadFile after a positive peek cannot strand the parent-death watch. */
static BOOL job_stopped(HANDLE parent, HANDLE pipe) {
  DWORD pending = 0;
  return WaitForSingleObject(parent, 0) != WAIT_TIMEOUT ||
         !PeekNamedPipe(pipe, NULL, 0, NULL, &pending, NULL) || pending != 0;
}

static DWORD job_permission(HANDLE parent, HANDLE pipe, char expected) {
  ULONGLONG start = GetTickCount64();
  for (;;) {
    DWORD pending = 0;
    if (GetTickCount64() - start >= JOB_HANDSHAKE_MS) return ERROR_TIMEOUT;
    if (!PeekNamedPipe(pipe, NULL, 0, NULL, &pending, NULL)) return ERROR_CANCELLED;
    if (pending != 0) {
      char command;
      DWORD bytes = 0;
      if (!ReadFile(pipe, &command, 1, &bytes, NULL) || bytes != 1 ||
          command != expected || job_stopped(parent, pipe)) return ERROR_CANCELLED;
      return ERROR_SUCCESS;
    }
    if (WaitForSingleObject(parent, JOB_POLL_MS) != WAIT_TIMEOUT) return ERROR_CANCELLED;
  }
}

/* Stop can race delivery of `empty`. Hold the channel until the daemon reads
 * that frame and closes its end. The Job and ticket are already settled. */
static void job_wait_for_control_close(HANDLE parent, HANDLE pipe) {
  ULONGLONG start = GetTickCount64();
  while (GetTickCount64() - start < JOB_HANDSHAKE_MS) {
    DWORD pending = 0;
    if (!PeekNamedPipe(pipe, NULL, 0, NULL, &pending, NULL)) return;
    if (pending != 0) {
      char command;
      DWORD bytes;
      if (!ReadFile(pipe, &command, 1, &bytes, NULL) || bytes != 1) return;
    }
    if (WaitForSingleObject(parent, JOB_POLL_MS) != WAIT_TIMEOUT) return;
  }
}

/* CREATE_NEW and exclusive sharing keep this exact file ours, even across
 * launch errors. Never delete by path, or delete on mere handle closure:
 * helper death must leave the pending record behind. */
static DWORD job_clear_ticket(HANDLE ticket, const wchar_t *path) {
  FILE_DISPOSITION_INFO disposition = {TRUE};
  if (!SetFileInformationByHandle(ticket, FileDispositionInfo, &disposition,
                                  sizeof(disposition))) {
    DWORD error = GetLastError();
    CloseHandle(ticket);
    return error;
  }
  if (!CloseHandle(ticket)) return GetLastError();
  if (GetFileAttributesW(path) != INVALID_FILE_ATTRIBUTES) return ERROR_ALREADY_EXISTS;
  DWORD error = GetLastError();
  return error == ERROR_FILE_NOT_FOUND ? ERROR_SUCCESS : error;
}

static DWORD job_create_child(HANDLE job, DWORD console, int argc, wchar_t **argv,
                              PROCESS_INFORMATION *child) {
  STARTUPINFOEXW startup = {0};
  HANDLE streams[] = {GetStdHandle(STD_INPUT_HANDLE), GetStdHandle(STD_OUTPUT_HANDLE),
                      GetStdHandle(STD_ERROR_HANDLE)};
  startup.StartupInfo.cb = sizeof(startup);
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  startup.StartupInfo.hStdInput = streams[0];
  startup.StartupInfo.hStdOutput = streams[1];
  startup.StartupInfo.hStdError = streams[2];
  SIZE_T bytes = 0;
  InitializeProcThreadAttributeList(NULL, 2, 0, &bytes);
  if (bytes == 0) return GetLastError();
  startup.lpAttributeList = (LPPROC_THREAD_ATTRIBUTE_LIST)malloc(bytes);
  if (startup.lpAttributeList == NULL) return ERROR_OUTOFMEMORY;
  DWORD error = ERROR_SUCCESS;
  if (!InitializeProcThreadAttributeList(startup.lpAttributeList, 2, 0, &bytes)) {
    error = GetLastError();
  } else {
    /* No AssignProcessToJobObject window, no breakaway and no fallback to
     * launching outside the Job if an enclosing Job refuses nesting. */
    wchar_t *line = build_command_line(argc, argv);
    if (line == NULL ||
        !UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
                                   &job, sizeof(job), NULL, NULL) ||
        !UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                   streams, sizeof(streams), NULL, NULL) ||
        !CreateProcessW(argv[0], line, NULL, NULL, TRUE,
                        EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED |
                            CREATE_UNICODE_ENVIRONMENT | console,
                        NULL, NULL, &startup.StartupInfo, child)) error = GetLastError();
    free(line);
    DeleteProcThreadAttributeList(startup.lpAttributeList);
  }
  free(startup.lpAttributeList);
  return error;
}

static BOOL job_watch(HANDLE parent, HANDLE pipe, HANDLE job, HANDLE process, BOOL stop,
                      BOOL report_exit) {
  BOOL exited = FALSE;
  BOOL stopping = FALSE;
  BOOL stopping_root = FALSE;
  for (;;) {
    if (!stopping && (stop || job_stopped(parent, pipe))) {
      stopping_root = !exited && WaitForSingleObject(process, 0) == WAIT_TIMEOUT;
      if (report_exit && !stopping_root) {
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION remaining;
        if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation,
                                       &remaining, sizeof(remaining), NULL)) return FALSE;
        if (remaining.ActiveProcesses != 0) (void)write_all(pipe, "pruned\n", 7);
      }
      if (!TerminateJobObject(job, ERROR_CANCELLED)) return FALSE;
      stopping = TRUE;
    }
    if (!exited) {
      DWORD waited = WaitForSingleObject(process, JOB_POLL_MS);
      if (waited == WAIT_TIMEOUT) continue;
      DWORD code;
      if (waited != WAIT_OBJECT_0 || !GetExitCodeProcess(process, &code)) return FALSE;
      exited = TRUE;
      if (report_exit) {
        /* Do not interpret a natural 1223 as a kill. An active root, a
         * successful forced stop and its matching status are all required. */
        const char *event = stopping_root && code == ERROR_CANCELLED ? "stopped" : "exit";
        if (!job_report(pipe, event, code)) {
          stop = TRUE;
          continue;
        }
      }
    }
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION counts;
    if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation,
                                   &counts, sizeof(counts), NULL)) return FALSE;
    if (counts.ActiveProcesses == 0) return TRUE;
    Sleep(JOB_POLL_MS);
  }
}

/* The created child already inherited the requested working directory in its
 * PEB. Move the helper itself to System32 so it never pins a temporary
 * workspace or verification tree while waiting for descendants or exiting. */
static DWORD job_release_cwd(void) {
  WCHAR systemDir[MAX_PATH];
  UINT length = GetSystemDirectoryW(systemDir, MAX_PATH);
  if (length == 0) {
    DWORD err = GetLastError();
    return err != ERROR_SUCCESS ? err : ERROR_GEN_FAILURE;
  }
  if (length < MAX_PATH) {
    if (SetCurrentDirectoryW(systemDir)) return ERROR_SUCCESS;
    DWORD err = GetLastError();
    return err != ERROR_SUCCESS ? err : ERROR_GEN_FAILURE;
  }
  WCHAR *wide = (WCHAR *)malloc((size_t)length * sizeof(WCHAR));
  if (wide == NULL) return ERROR_OUTOFMEMORY;
  UINT again = GetSystemDirectoryW(wide, length);
  DWORD err = ERROR_INSUFFICIENT_BUFFER;
  if (again == 0) {
    err = GetLastError();
    if (err == ERROR_SUCCESS) err = ERROR_GEN_FAILURE;
  } else if (again < length) {
    if (SetCurrentDirectoryW(wide)) {
      err = ERROR_SUCCESS;
    } else {
      err = GetLastError();
      if (err == ERROR_SUCCESS) err = ERROR_GEN_FAILURE;
    }
  }
  free(wide);
  return err;
}

static int run_job(int argc, wchar_t **argv) {
  _invalid_parameter_handler previous = _set_thread_local_invalid_parameter_handler(job_invalid_fd);
  HANDLE pipe = (HANDLE)_get_osfhandle(3);
  _set_thread_local_invalid_parameter_handler(previous);
  if (GetFileType(pipe) != FILE_TYPE_PIPE) return HELPER_EXIT_USAGE;

  DWORD error = ERROR_INVALID_PARAMETER;
  HANDLE parent = NULL;
  HANDLE job = NULL;
  HANDLE ticket = INVALID_HANDLE_VALUE;
  int result = HELPER_EXIT_TRANSPORT_FAILED;
  if (argc < 6 || !job_absolute_path(argv[3]) || !job_absolute_path(argv[5]) ||
      argv[2][0] == 0 || argv[2][wcsspn(argv[2], L"0123456789")] != 0) goto refused;
  errno = 0;
  DWORD pid = wcstoul(argv[2], NULL, 10);
  if (pid == 0 || errno == ERANGE) goto refused;
  DWORD console;
  if (wcscmp(argv[4], L"hidden") == 0) console = CREATE_NO_WINDOW;
  else if (wcscmp(argv[4], L"none") == 0) console = DETACHED_PROCESS;
  else goto refused;

  parent = OpenProcess(SYNCHRONIZE, FALSE, pid);
  if (parent == NULL) {
    error = GetLastError();
    goto refused;
  }
  job = CreateJobObjectW(NULL, NULL);
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (job == NULL || !SetInformationJobObject(job, JobObjectExtendedLimitInformation,
                                              &limits, sizeof(limits))) {
    error = GetLastError();
    goto refused;
  }
  ticket = CreateFileW(argv[3], DELETE, 0, NULL, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, NULL);
  if (ticket == INVALID_HANDLE_VALUE) {
    error = GetLastError();
    goto refused;
  }
  error = ERROR_CANCELLED;
  if (job_stopped(parent, pipe) || !write_all(pipe, "ready\n", 6)) goto refused;
  error = job_permission(parent, pipe, 'G');
  if (error != ERROR_SUCCESS) goto refused;
  PROCESS_INFORMATION child = {0};
  error = job_create_child(job, console, argc - 5, argv + 5, &child);
  if (error != ERROR_SUCCESS) goto refused;
  for (int fd = 0; fd < 3; ++fd) (void)_close(fd);

  /* Child already exists suspended inside the Job: any failure from here on
   * must terminate and observe it via the Job, never report it as uncreated. */
  DWORD fault = job_release_cwd();
  BOOL started = FALSE;
  if (fault != ERROR_SUCCESS) {
    error = fault;
  } else {
    started = job_report(pipe, "started", child.dwProcessId);
    error = started ? job_permission(parent, pipe, 'R') : ERROR_CANCELLED;
    if (error == ERROR_SUCCESS && ResumeThread(child.hThread) == (DWORD)-1) {
      fault = error = GetLastError();
      if (fault == ERROR_SUCCESS) fault = error = ERROR_GEN_FAILURE;
      (void)job_report(pipe, "fault", fault);
    } else if (error == ERROR_TIMEOUT) {
      fault = error;
      (void)job_report(pipe, "fault", fault);
    }
  }
  CloseHandle(child.hThread);
  if (job_watch(parent, pipe, job, child.hProcess, error != ERROR_SUCCESS, started)) {
    DWORD clear_error = job_clear_ticket(ticket, argv[3]);
    if (clear_error != ERROR_SUCCESS && fault == ERROR_SUCCESS) fault = clear_error;
  } else {
    DWORD watch_error = GetLastError();
    if (watch_error == ERROR_SUCCESS) watch_error = ERROR_GEN_FAILURE;
    if (fault == ERROR_SUCCESS) fault = watch_error;
    CloseHandle(ticket);  /* Unknown: the file stays pending. */
  }
  CloseHandle(child.hProcess);
  if (fault != ERROR_SUCCESS) (void)job_report(pipe, "fault", fault);
  else if (write_all(pipe, "empty\n", 6)) {
    result = HELPER_EXIT_OK;
    job_wait_for_control_close(parent, pipe);
  }
  goto cleanup;

refused:
  if (ticket != INVALID_HANDLE_VALUE) {
    DWORD clear_error = job_clear_ticket(ticket, argv[3]);
    if (clear_error != ERROR_SUCCESS) error = clear_error;
  }
  (void)job_report(pipe, "error", error);
  result = HELPER_EXIT_VENDOR_LAUNCH_FAILED;

cleanup:
  if (job != NULL) CloseHandle(job);
  if (parent != NULL) CloseHandle(parent);
  return result;
}
