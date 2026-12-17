/** The program the editor starts with (design/frontend.md#saving-the-code). */
export const STARTER_PROGRAM = `#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum Status { STATUS_OK = 0 };

typedef struct Node {
  char label[16];
  int value;
  struct Node *next;
} Node;

static Node *push_front(Node *head, const char *label, int value) {
  Node *node = malloc(sizeof(*node));
  if (node == NULL) return head;
  Node init = { .value = value, .next = head };
  strncpy(init.label, label, sizeof(init.label) - 1);
  *node = init;
  return node;
}

int main(void) {
  const char *names[] = { "third", "second", "first" };
  Node *head = NULL;
  for (int i = 0; i < 3; i++) {
    head = push_front(head, names[i], (3 - i) * 10);
  }

  for (const Node *cur = head; cur != NULL; cur = cur->next) {
    printf("%s=%d%s", cur->label, cur->value, cur->next != NULL ? " -> " : "\\n");
  }

  while (head != NULL) {
    Node *next = head->next;
    free(head);
    head = next;
  }
  return STATUS_OK;
}
`;
