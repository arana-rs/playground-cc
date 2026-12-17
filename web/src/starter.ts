/** The program the editor starts with (design/frontend.md#saving-the-code). */
export const STARTER_PROGRAM = `#include <stdio.h>
#include <string.h>

int main(void) {
  char name[64];
  printf("Your name: ");
  if (fgets(name, (int)sizeof(name), stdin) == NULL) {
    puts("Hello, world!");
    return 0;
  }

  char *nl = strchr(name, '\\n');
  if (nl != NULL) *nl = '\\0';
  printf("Hello, %s!\\n", name[0] != '\\0' ? name : "world");

  int a = 0, b = 0;
  printf("Two integers: ");
  if (scanf("%d %d", &a, &b) == 2) {
    printf("%d + %d = %d\\n", a, b, a + b);
  }
  return 0;
}
`;
