struct Box {
  int value;
};

extern struct Box item;

int main(void) {
  return item.value;
}
