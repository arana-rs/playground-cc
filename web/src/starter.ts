/** The program the editor starts with (design/frontend.md#saving-the-code). */
export const STARTER_PROGRAM = `#include <stddef.h>
#include <stdio.h>
#include <string.h>

static int sum_range(const int *begin, const int *end) {
  int total = 0;
  for (const int *p = begin; p < end; p++) {
    total += *p;
  }
  return total;
}

int main(int argc, char *argv[]) {
  char message[32] = "Hello, world!";
  printf("%s (%zu chars)\\n", message, strlen(message));

  int values[] = {10, 20, 30, 40};
  const size_t count = sizeof(values) / sizeof(values[0]);
  const int *end = values + count;
  printf("sum=%d, count=%td, last=%d\\n",
         sum_range(values, end), end - values, *(end - 1));

  char label[32];
  strcpy(label, argv[0]);
  strcat(label, ".c");
  const char *word = strstr(message, "world");
  printf("file=%s (argc=%d), match=%s, end=%p\\n",
         label, argc, word != NULL ? word : "none", (void *)argv[argc]);
  return 0;
}
`;
