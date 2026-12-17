/** The program the editor starts with (design/frontend.md#saving-the-code). */
export const STARTER_PROGRAM = `#include <stdio.h>
#include <stdlib.h>

enum Step { ITEM_VALUE = 10, ITEM_COUNT = 4 };

typedef struct Node {
  int value;
  struct Node *next;
} Node;

static Node *push_front(Node *head, int value) {
  Node *node = malloc(sizeof(*node));
  if (node == NULL) return head;
  Node init = { .value = value, .next = head };
  *node = init;
  return node;
}

int main(void) {
  Node *head = NULL;
  for (int i = ITEM_COUNT; i >= 1; i--) {
    head = push_front(head, i * ITEM_VALUE);
  }

  for (Node *cur = head; cur != NULL; cur = cur->next) {
    printf("%d%s", cur->value, cur->next != NULL ? " -> " : "\\n");
  }

  while (head != NULL) {
    Node *next = head->next;
    free(head);
    head = next;
  }
  return 0;
}
`;
