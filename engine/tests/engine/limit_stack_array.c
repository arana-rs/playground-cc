int f(void) {
  char big[1L << 40];
  return big[0];
}

int main(void) {
  return f();
}
